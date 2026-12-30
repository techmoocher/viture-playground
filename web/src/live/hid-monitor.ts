/**
 * Passive WebHID observer. It adds listeners next to the SDK's own `oninputreport` handlers and never sends,
 * consumes or decodes anything. An arrival proves that the transport is active. It does NOT prove that the SDK
 * turned the report into a pose, so nothing here is ever given to the engine.
 */
import type { HidDeviceLike, HidReportEvent } from './sdk-types.ts';

/** From the interface layout only (as the SDK itself guesses): the IMU interface has no output or feature reports. */
export type ReportRole = 'imu_interface' | 'control_interface' | 'ambiguous';

export interface ReportRow {
  readonly session: number;
  readonly tArrival: number;
  readonly tEvent: number;
  readonly role: ReportRole;
  readonly reportId: number;
  readonly byteLength: number;
}

export function roles(devices: readonly HidDeviceLike[]): ReportRole[] {
  const writable = devices.map((d) => d.collections.some((c) => (c.outputReports ?? []).length + (c.featureReports ?? []).length > 0));
  const separable = devices.length === 2 && writable[0] !== writable[1];
  return writable.map((w) => (!separable ? 'ambiguous' : w ? 'control_interface' : 'imu_interface'));
}

export function monitorReports(devices: readonly HidDeviceLike[], session: number, now: () => number, sink: (r: ReportRow) => void): () => void {
  const role = roles(devices);
  const detach = devices.map((d, i) => {
    const f = (e: HidReportEvent): void => sink({
      session, tArrival: now(), tEvent: e.timeStamp, role: role[i]!, reportId: e.reportId, byteLength: e.data.byteLength,
    });
    d.addEventListener('inputreport', f);
    return () => d.removeEventListener('inputreport', f);
  });
  return () => detach.forEach((f) => f());
}
