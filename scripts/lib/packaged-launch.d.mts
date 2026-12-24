export interface PackagedBuildInfo {
  schemaVersion: number;
  version: string;
  buildId: string;
  commit: string;
  dirty: boolean;
  builtAt: string;
  sourceFingerprint: string;
  buildInputFingerprint: string;
}

export interface PackagedCandidate {
  dir: string;
  exe: string;
  asar: string;
  meta: PackagedBuildInfo | null;
  explicit: boolean;
  asarMtimeMs: number;
  builtAtMs: number;
}

export interface PackageFreshness {
  status: 'CURRENT' | 'STALE' | 'UNKNOWN';
  needsRebuild: boolean;
  reason: string;
  currentSourceFingerprint: string;
  currentBuildInputFingerprint: string;
}

export declare function computeBuildInputFingerprint(root?: string): string;
export declare function computeGitBuildIdentity(root?: string): { version: string; commit: string; dirty: boolean; buildId: string };
export declare function readBuildIdFromAsar(asarPath: string): string | null;
export declare function writePackagedBuildInfo(root: string, outDir: string): PackagedBuildInfo;
export declare function readPackagedBuildInfo(outDir: string): PackagedBuildInfo | null;
export declare function listPackagedCandidates(root?: string): PackagedCandidate[];
export declare function getPackageFreshness(root: string, candidate: PackagedCandidate): PackageFreshness;
export declare function listRunningStudyTrackProcesses(): string[];
export declare function isPathInside(childPath: string, parentDir: string): boolean;
export declare function canRebuildPackage(root: string): boolean;
export declare function sha256FileHex(file: string): string | null;
