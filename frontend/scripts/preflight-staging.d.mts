export interface StagingVarResult {
  name: string;
  ok: boolean;
  reason: string;
}

export interface StagingPreflightReport {
  ok: boolean;
  fileExists: boolean;
  results: StagingVarResult[];
  errors: string[];
}

export function validateFrontendStagingEnv(envPath?: string): StagingPreflightReport;
export function assertFrontendStagingEnv(envPath?: string): StagingPreflightReport;
