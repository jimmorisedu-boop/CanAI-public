import { detectShotsFile } from './mediaOps.js'
import { MAX_VIDEO_CUTS } from '../../packages/project-context/media.js'

/** Scores on real clips: cuts 15–41, camera motion 2–4. Same value as the timeline's default. */
const CUT_SCORE = 10

/** Exact shot changes for a video in the folder. It only sharpens a report, so a missing
 * ffmpeg or an unreadable file means no list, never a failed review. */
export async function measureVideoCuts(file: string, detect = detectShotsFile): Promise<number[] | undefined> {
  try {
    const strong = (await detect(file)).filter(shot => shot.score >= CUT_SCORE)
    // The strongest cuts win when a long film has more than the prompt can carry.
    return strong.sort((a, b) => b.score - a.score).slice(0, MAX_VIDEO_CUTS)
      .map(shot => Math.round(shot.time * 100) / 100).sort((a, b) => a - b)
  } catch { return undefined }
}
