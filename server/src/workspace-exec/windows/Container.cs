using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace CanAI.WorkspaceExec {
internal sealed class Container : IDisposable {
  internal IntPtr Job, Process, Output, Error;
  internal int ProcessId;
  private IntPtr sid;
  private string profile;
  private static void Check(bool ok,string action) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error(),action); }
  private static void LowLabel(string path) {
    IntPtr descriptor,sacl; uint size; bool present,defaulted;
    Check(Native.ConvertStringSecurityDescriptorToSecurityDescriptor("S:(ML;OICI;NW;;;LW)",1,out descriptor,out size),"Create workspace integrity label");
    try {
      Check(Native.GetSecurityDescriptorSacl(descriptor,out present,out sacl,out defaulted),"Read workspace integrity label");
      uint result=Native.SetNamedSecurityInfo(path,1,0x10,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,sacl);
      if(result!=0) throw new Win32Exception((int)result,"Set isolated workspace integrity label");
    } finally { Native.LocalFree(descriptor); }
  }
  private static List<string> WorkspacePaths(string root) {
    var result=new List<string>();var queue=new Queue<string>();queue.Enqueue(Program.LongPath(root));
    while(queue.Count>0) foreach(string file in Directory.GetFileSystemEntries(queue.Dequeue())) {
      var attrs=File.GetAttributes(file);
      if((attrs&FileAttributes.ReparsePoint)!=0) throw new InvalidOperationException("Linked files are not allowed in the isolated workspace");
      result.Add(file);if(result.Count>10000) throw new InvalidOperationException("Isolated workspace file count exceeded");
      if((attrs&FileAttributes.Directory)!=0) queue.Enqueue(file);
    }
    return result;
  }
  internal static string Quote(string value) {
    var result=new StringBuilder("\""); int slashes=0;
    foreach(char ch in value) {
      if(ch=='\\') { slashes++; continue; }
      if(ch=='\"') result.Append('\\',slashes*2+1).Append(ch);
      else result.Append('\\',slashes).Append(ch);
      slashes=0;
    }
    return result.Append('\\',slashes*2).Append('"').ToString();
  }
  internal Container(string root,string executable,string[] args,Dictionary<string,string> environment,string identity,string controlRoot) {
    IntPtr attributes=IntPtr.Zero,capsPtr=IntPtr.Zero,handlesPtr=IntPtr.Zero,environmentPtr=IntPtr.Zero;
    IntPtr outWrite=IntPtr.Zero,errWrite=IntPtr.Zero,input=IntPtr.Zero;
    Native.ProcessInfo process=new Native.ProcessInfo();
    try {
      string name="CanAI.Workspace."+identity;
      int result=Native.CreateAppContainerProfile(name,"CanAI isolated project command","Temporary local task without network capabilities",IntPtr.Zero,0,out sid);
      if(result==0) profile=name;
      else if(result==unchecked((int)0x800700B7)) result=Native.DeriveAppContainerSidFromAppContainerName(name,out sid);
      if(result<0) Marshal.ThrowExceptionForHR(result);
      profile=name;
      if((File.GetAttributes(root)&FileAttributes.ReparsePoint)!=0) throw new InvalidOperationException("Isolated workspace root cannot be linked");
      var workspacePaths=WorkspacePaths(root);
      var principal=new SecurityIdentifier(sid);
      var acl=Directory.GetAccessControl(root);
      acl.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User,FileSystemRights.FullControl,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
      acl.AddAccessRule(new FileSystemAccessRule(principal,FileSystemRights.Modify|FileSystemRights.Synchronize,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
      Directory.SetAccessControl(root,acl);
      LowLabel(root);
      foreach(string file in workspacePaths) LowLabel(file);
      var security=new Native.SecurityAttributes { Length=Marshal.SizeOf(typeof(Native.SecurityAttributes)), Inherit=1 };
      Check(Native.CreatePipe(out Output,out outWrite,ref security,4096),"Create stdout pipe");
      Check(Native.CreatePipe(out Error,out errWrite,ref security,4096),"Create stderr pipe");
      Check(Native.SetHandleInformation(Output,1,0),"Isolate stdout handle");
      Check(Native.SetHandleInformation(Error,1,0),"Isolate stderr handle");
      input=Native.CreateFile("NUL",0x80000000,3,ref security,3,0,IntPtr.Zero);
      if(input==new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(),"Open isolated stdin");
      IntPtr size=IntPtr.Zero;
      Native.InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);
      attributes=Marshal.AllocHGlobal(size);
      Check(Native.InitializeProcThreadAttributeList(attributes,2,0,ref size),"Initialize sandbox attributes");
      var caps=new Native.SecurityCapabilities { Sid=sid };
      capsPtr=Marshal.AllocHGlobal(Marshal.SizeOf(caps)); Marshal.StructureToPtr(caps,capsPtr,false);
      Check(Native.UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20009),capsPtr,new IntPtr(Marshal.SizeOf(caps)),IntPtr.Zero,IntPtr.Zero),"Apply AppContainer without network capabilities");
      handlesPtr=Marshal.AllocHGlobal(IntPtr.Size*3);
      Marshal.Copy(new IntPtr[]{input,outWrite,errWrite},0,handlesPtr,3);
      Check(Native.UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),handlesPtr,new IntPtr(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero),"Restrict inherited handles");
      var startup=new Native.StartupInfoEx { Attributes=attributes };
      startup.Info.Size=Marshal.SizeOf(startup); startup.Info.Flags=0x101; startup.Info.Show=0;
      startup.Info.Input=input; startup.Info.Output=outWrite; startup.Info.Error=errWrite;
      var envKeys=new List<string>(environment.Keys);envKeys.Sort(StringComparer.OrdinalIgnoreCase);
      var env=new StringBuilder(); foreach(string key in envKeys) env.Append(key).Append('=').Append(environment[key]).Append('\0'); env.Append('\0');
      environmentPtr=Marshal.StringToHGlobalUni(env.ToString());
      var command=new StringBuilder(Quote(executable));foreach(string arg in args) command.Append(' ').Append(Quote(arg));
      if(File.Exists(Path.Combine(controlRoot,"cancel"))) throw new OperationCanceledException("Command stopped before process creation");
      Check(Native.CreateProcess(executable,command,IntPtr.Zero,IntPtr.Zero,true,0x08080404,environmentPtr,root,ref startup,out process),"Start AppContainer process");
      Process=process.Process;ProcessId=process.ProcessId;
      Job=Native.CreateJobObject(IntPtr.Zero,null);Check(Job!=IntPtr.Zero,"Create command job");
      var limits=new Native.ExtendedLimit();limits.Basic.Flags=0x2000|0x8|0x100|0x200;limits.Basic.ActiveProcesses=16;limits.ProcessMemory=new UIntPtr(1024UL*1024*1024);limits.JobMemory=new UIntPtr(1024UL*1024*1024);
      Check(Native.SetInformationJobObject(Job,9,ref limits,(uint)Marshal.SizeOf(limits)),"Limit command job");
      Check(Native.AssignProcessToJobObject(Job,Process),"Contain process tree");
      if(Native.ResumeThread(process.Thread)==0xffffffff) throw new Win32Exception(Marshal.GetLastWin32Error(),"Resume isolated process");
    } catch { if(process.Process!=IntPtr.Zero) Native.TerminateProcess(process.Process,125); Dispose(); throw; }
    finally {
      if(process.Thread!=IntPtr.Zero) Native.CloseHandle(process.Thread);
      if(outWrite!=IntPtr.Zero) Native.CloseHandle(outWrite); if(errWrite!=IntPtr.Zero) Native.CloseHandle(errWrite); if(input!=IntPtr.Zero && input!=new IntPtr(-1)) Native.CloseHandle(input);
      if(attributes!=IntPtr.Zero) { Native.DeleteProcThreadAttributeList(attributes);Marshal.FreeHGlobal(attributes); }
      if(capsPtr!=IntPtr.Zero) Marshal.FreeHGlobal(capsPtr);if(handlesPtr!=IntPtr.Zero) Marshal.FreeHGlobal(handlesPtr);if(environmentPtr!=IntPtr.Zero) Marshal.FreeHGlobal(environmentPtr);
    }
  }
  internal void Stop() {
    if(Job==IntPtr.Zero) return;
    Native.TerminateJobObject(Job,125);
    for(int index=0;index<100;index++) { Native.Accounting info; Check(Native.QueryInformationJobObject(Job,1,out info,(uint)Marshal.SizeOf(typeof(Native.Accounting)),IntPtr.Zero),"Confirm isolated process tree closure"); if(info.Active==0) return; System.Threading.Thread.Sleep(10); }
    throw new InvalidOperationException("The isolated process tree did not stop in time");
  }
  public void Dispose() {
    if(Job!=IntPtr.Zero) { Native.CloseHandle(Job);Job=IntPtr.Zero; }
    if(Process!=IntPtr.Zero) { Native.CloseHandle(Process);Process=IntPtr.Zero; }
    if(Output!=IntPtr.Zero) { Native.CloseHandle(Output);Output=IntPtr.Zero; } if(Error!=IntPtr.Zero) { Native.CloseHandle(Error);Error=IntPtr.Zero; }
    if(sid!=IntPtr.Zero) { Native.FreeSid(sid);sid=IntPtr.Zero; }
    if(profile!=null) { Native.DeleteAppContainerProfile(profile);profile=null; }
  }
}
}
