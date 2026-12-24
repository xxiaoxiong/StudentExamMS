export declare const V2_STATUSES: string[];
export declare const V2_GATE_IDS: string[];
export declare function validateV2Ledger(ledger: any, opts?: { root?: string }): { ok: boolean; errors: string[]; tasks: any[]; byId: Map<string, any> };
export declare function computeV2Gates(ledger: any): any[];
export declare function computeV2ReleaseStatus(ledger: any, evidence?: any): any;
export declare function buildV2TasksMarkdown(ledger: any, gates: any[], release: any): string;
export declare function buildV2EvidenceMarkdown(task: any, ledger: any): string;
export declare function buildV2AcceptanceMarkdown(ledger: any, gates: any[], release: any, evidence: any): string;
