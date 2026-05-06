export interface AutoresearchExitPolicyInput {
  passed: boolean;
  improved: boolean;
  failOnRegression: boolean;
}

export function shouldFailAutoresearch(input: AutoresearchExitPolicyInput): boolean {
  if (!input.passed) return true;
  return input.failOnRegression && !input.improved;
}
