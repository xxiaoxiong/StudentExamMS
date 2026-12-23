export declare function buildRequirementsTrace(reqRows: Array<{ id: string; priority: string; tasks: string[]; status: string }>): string;
export declare function buildTasksMarkdown(input: {
  taskbookRaw: string;
  ledger: { updatedAt?: string | null; tasks: Array<{ id: string; stage: string; status: string }> };
  reqRows: Array<{ id: string; status: string }>;
  atResults?: { items?: Array<{ id: string; status: string }> } | null;
  s7Results?: { summary?: Record<string, number>; items?: Array<{ key: string; status: string }> } | null;
}): string;
