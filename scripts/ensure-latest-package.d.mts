import type { PackagedCandidate, PackageFreshness } from './lib/packaged-launch.mjs';

export declare function decideLaunchPlan(root: string, options?: { rebuild?: boolean; noBuild?: boolean }): {
  action: 'LAUNCH_EXISTING' | 'REBUILD_AND_LAUNCH' | 'NO_PACKAGED_UNAVAILABLE';
  candidate: PackagedCandidate | null;
  candidatesCount: number;
  freshness: PackageFreshness | null;
  buildable: boolean;
  buildReason: string;
};
