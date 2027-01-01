/** The small part of VITURE Web SDK 2.4.2 and WebHID that W0 uses. Own declarations: the SDK is never committed. */

export interface SdkPose {
  readonly roll: number; readonly pitch: number; readonly yaw: number;
  readonly qw: number; readonly qx: number; readonly qy: number; readonly qz: number;
}

export interface SdkDevice {
  readonly isConnected: boolean;
  readonly productName: string;
  readonly deviceType: number;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  supportsImuFrequency(frequency: number, mode: number): boolean;
  onPose(cb: (pose: SdkPose) => void, frequency: number): Promise<void>;
  offPose(): Promise<void>;
}

/** One loaded WASM module. A new device object is made for every session. */
export interface SdkRuntime {
  readonly version: string;
  createDevice(): SdkDevice;
}

export interface HidReportEvent {
  readonly reportId: number;
  readonly timeStamp: number;
  readonly data: { readonly byteLength: number };
}

export interface HidDeviceLike {
  readonly vendorId: number;
  readonly productId: number;
  readonly opened: boolean;
  readonly collections: readonly { readonly outputReports?: readonly unknown[]; readonly featureReports?: readonly unknown[] }[];
  oninputreport: ((e: HidReportEvent) => void) | null;
  addEventListener(type: 'inputreport', f: (e: HidReportEvent) => void): void;
  removeEventListener(type: 'inputreport', f: (e: HidReportEvent) => void): void;
  close(): Promise<void>;
}

export interface HidLike {
  getDevices(): Promise<HidDeviceLike[]>;
  addEventListener(type: 'disconnect', f: (e: { device: HidDeviceLike }) => void): void;
  removeEventListener(type: 'disconnect', f: (e: { device: HidDeviceLike }) => void): void;
}

export const VITURE_VID = 0x35ca;
/** The two "Viture Pro" product ids in the SDK's own list; G0 used 0x101d. */
export const PRO_PIDS: readonly number[] = [0x1019, 0x101d];
export const IMU_MODE_POSE = 1;
/** VITURE_IMU_FREQUENCY_* index by Hz (docs/sdk-notes.md; the native binding uses the same table). */
export const POSE_RATES: readonly { readonly hz: number; readonly index: number }[] = [
  { hz: 240, index: 3 }, { hz: 120, index: 2 }, { hz: 90, index: 1 }, { hz: 60, index: 0 },
];
