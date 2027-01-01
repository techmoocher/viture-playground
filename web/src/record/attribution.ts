/** Which recorded pose decided each commit. */
import type { PoseInput } from '../core/types.ts';
import type { Recording } from './import.ts';

export interface DecidedCommit { readonly chord: string; readonly pose: PoseInput }

/**
 * By the recorded input index, never by time: all poses of one message share their arrival time, and a commit can be decided by
 * any of them.
 */
export function decidingPoses(rec: Recording): DecidedCommit[] {
  return rec.events.flatMap((e, i) => {
    if (e.type !== 'raw_commit') return [];
    const pose = rec.causes[i];
    if (pose?.type !== 'pose') throw new Error(`the pose that decided event ${e.id} is not recorded`);
    return [{ chord: e.chord!, pose }];
  });
}
