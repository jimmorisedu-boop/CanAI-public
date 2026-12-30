using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace CanAI.WorkspaceExec {
internal static class Program {
  private static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
  private static int outputExceeded;
  internal static string LongPath(string value) {
    string full=Path.GetFullPath(value);
    if(full.StartsWith(@"\\?\",StringComparison.Ordinal)) return full;
    return full.StartsWith(@"\\",StringComparison.Ordinal) ? @"\\?\UNC\"+full.Substring(2) : @"\\?\"+full;
  }
  private static bool WithinWorkLimit(string work) {
    var queue=new Queue<string>();queue.Enqueue(LongPath(work));int count=0;long size=0;
    while(queue.Count>0) foreach(string file in Directory.GetFileSystemEntries(queue.Dequeue())) {
      var info=new FileInfo(file);if((info.Attributes&FileAttributes.ReparsePoint)!=0) return false;
      if(++count>10000) return false;
      if((info.Attributes&FileAttributes.Directory)!=0) queue.Enqueue(file);
      else { size+=info.Length;if(size>1024L*1024*1024) return false; }
    }
    return true;
  }
  private static void Save(string root,object value) {
    string target=Path.Combine(root,"result.json"),tmp=target+"."+Process.GetCurrentProcess().Id+".tmp";
    File.WriteAllText(tmp,Json.Serialize(value),new UTF8Encoding(false));
    if(File.Exists(target)) File.Replace(tmp,target,null);else File.Move(tmp,target);
  }
  private static Task Drain(IntPtr handle,string file) {
    return Task.Factory.StartNew(delegate {
      using(var input=new FileStream(new SafeFileHandle(handle,true),FileAccess.Read))
      using(var output=new FileStream(file,FileMode.Create,FileAccess.Write,FileShare.ReadWrite)) {
        byte[] buffer=new byte[4096];int count,total=0;
        while((count=input.Read(buffer,0,buffer.Length))>0) {
          if(total+count>1024*1024) { Interlocked.Exchange(ref outputExceeded,1);break; }
          output.Write(buffer,0,count);output.Flush();total+=count;
        }
      }
    },TaskCreationOptions.LongRunning);
  }
  private static bool HasMediumIntegrity() {
    IntPtr token=IntPtr.Zero, buf=IntPtr.Zero;
    try {
      if(!Native.OpenProcessToken(Process.GetCurrentProcess().Handle,0x0008,out token)) return false;
      int len=0; Native.GetTokenInformation(token,25,IntPtr.Zero,0,out len);
      if(len<=0) return false;
      buf=Marshal.AllocHGlobal(len);
      if(!Native.GetTokenInformation(token,25,buf,len,out len)) return false;
      IntPtr sid=Marshal.ReadIntPtr(buf);
      byte count=Marshal.ReadByte(Native.GetSidSubAuthorityCount(sid));
      if(count==0) return false;
      uint rid=(uint)Marshal.ReadInt32(Native.GetSidSubAuthority(sid,(uint)(count-1)));
      return rid>=0x2000;
    } catch { return false; }
    finally { if(buf!=IntPtr.Zero) Marshal.FreeHGlobal(buf); if(token!=IntPtr.Zero) Native.CloseHandle(token); }
  }
  public static int Main(string[] args) {
    AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling",false);
    AppContext.SetSwitch("Switch.System.IO.BlockLongPaths",false);
    if(args.Length==1 && args[0]=="--check-integrity") return HasMediumIntegrity() ? 0 : 1;
    if(args.Length==2 && args[0]=="--cleanup" && System.Text.RegularExpressions.Regex.IsMatch(args[1],"\\A[a-f0-9]{32}\\z")) return Native.DeleteAppContainerProfile("CanAI.Workspace."+args[1])<0 ? 1 : 0;
    if(args.Length==4 && args[0]=="--alive") {
      try { using(var process=Process.GetProcessById(Int32.Parse(args[1]))) { return process.StartTime.ToUniversalTime().Ticks.ToString()==args[2] && String.Equals(process.MainModule.FileName,Path.GetFullPath(args[3]),StringComparison.OrdinalIgnoreCase) && !process.HasExited ? 0 : 1; } } catch { return 1; }
    }
    if(args.Length!=1) return 2;
    string manifest=LongPath(args[0]),root=Path.GetDirectoryName(manifest);
    FileStream claim=null;
    try {
      claim=new FileStream(Path.Combine(root,"claim"),FileMode.CreateNew,FileAccess.Write,FileShare.Read);
      var spec=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(manifest,Encoding.UTF8));
      string work=Path.GetFullPath((string)spec["work"]),executable=Path.GetFullPath((string)spec["executable"]);
      if(!executable.StartsWith(work+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Executable must be staged inside the isolated workspace");
      var arguments=new List<string>();foreach(object arg in (ArrayList)spec["args"]) arguments.Add((string)arg);
      var environment=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);foreach(var pair in (Dictionary<string,object>)spec["environment"]) environment[pair.Key]=(string)pair.Value;
      int timeout=Convert.ToInt32(spec["timeoutMs"]);string identity=(string)spec["identity"];
      var started=DateTime.UtcNow;
      var helperTicks=Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString();
      using(var container=new Container(work,executable,arguments.ToArray(),environment,identity,root)) {
        var stdout=Drain(container.Output,Path.Combine(root,"stdout.log"));container.Output=IntPtr.Zero;
        var stderr=Drain(container.Error,Path.Combine(root,"stderr.log"));container.Error=IntPtr.Zero;
        Save(root,new {status="running",pid=container.ProcessId,helperPid=Process.GetCurrentProcess().Id,helperTicks=helperTicks,startedAt=started.ToString("o"),sandbox="windows-appcontainer",network="disabled"});
        string status="passed";
        var heartbeat=DateTime.UtcNow;
        while(Native.WaitForSingleObject(container.Process,50)==258) {
          if(File.Exists(Path.Combine(root,"cancel"))) { status="cancelled";container.Stop();break; }
          if((DateTime.UtcNow-started).TotalMilliseconds>timeout) { status="timed_out";container.Stop();break; }
          if(Interlocked.CompareExchange(ref outputExceeded,0,0)!=0) { status="output_limit";container.Stop();break; }
          if((DateTime.UtcNow-heartbeat).TotalMilliseconds>1000) {
            if(!WithinWorkLimit(work)) { status="output_limit";container.Stop();break; }
            heartbeat=DateTime.UtcNow;Save(root,new {status="running",pid=container.ProcessId,helperPid=Process.GetCurrentProcess().Id,helperTicks=helperTicks,startedAt=started.ToString("o"),updatedAt=heartbeat.ToString("o"),sandbox="windows-appcontainer",network="disabled"});
          }
        }
        Native.WaitForSingleObject(container.Process,5000);
        uint exit;Native.GetExitCodeProcess(container.Process,out exit);
        container.Stop(); // Descendants cannot outlive the command's main process.
        if(!Task.WaitAll(new Task[]{stdout,stderr},5000)) throw new InvalidOperationException("Isolated command output did not close in time");
        if(status=="passed" && (Interlocked.CompareExchange(ref outputExceeded,0,0)!=0 || !WithinWorkLimit(work))) status="output_limit";
        if(status=="passed" && exit!=0) status="failed";
        Save(root,new {status=status,exitCode=exit,pid=container.ProcessId,helperPid=Process.GetCurrentProcess().Id,startedAt=started.ToString("o"),finishedAt=DateTime.UtcNow.ToString("o"),sandbox="windows-appcontainer",network="disabled"});
        return 0;
      }
    } catch(Exception error) {
      Console.Error.WriteLine(error.GetType().FullName+": "+error.Message);
      if(claim==null && error is IOException) return 3;
      try { Save(root,new {status="failed",exitCode=125,error=error.Message,errorCode=error is System.ComponentModel.Win32Exception ? ((System.ComponentModel.Win32Exception)error).NativeErrorCode : 0,finishedAt=DateTime.UtcNow.ToString("o"),sandbox="windows-appcontainer",network="disabled"}); } catch {}
      return 1;
    } finally { if(claim!=null) claim.Dispose(); }
  }
}
}
