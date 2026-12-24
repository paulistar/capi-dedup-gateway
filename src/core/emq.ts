export interface EmqParameterSpec {
  field: string;
  weight: number;
  recommendation: string;
}

export const EMQ_WEIGHTS: ReadonlyArray<EmqParameterSpec> = [
  {
    field: 'em',
    weight: 3.0,
    recommendation: 'Send normalized SHA-256 email (em) to maximize user matching.',
  },
  {
    field: 'ph',
    weight: 2.5,
    recommendation: 'Send normalized E.164 SHA-256 phone (ph) with country code (+55 for BR).',
  },
  {
    field: 'fbc',
    weight: 1.5,
    recommendation: 'Preserve and forward the _fbc click identifier cookie from the landing page.',
  },
  {
    field: 'fbp',
    weight: 1.5,
    recommendation: 'Preserve and forward the _fbp browser identifier cookie.',
  },
  {
    field: 'fn',
    weight: 0.75,
    recommendation: 'Include normalized SHA-256 first name (fn).',
  },
  {
    field: 'ln',
    weight: 0.75,
    recommendation: 'Include normalized SHA-256 last name (ln).',
  },
  {
    field: 'external_id',
    weight: 0.5,
    recommendation: 'Include a stable hashed external_id (CRM lead ID or user ID).',
  },
  {
    field: 'client_ip_address',
    weight: 0.5,
    recommendation: 'Forward client_ip_address captured at the edge or browser session.',
  },
  {
    field: 'client_user_agent',
    weight: 0.5,
    recommendation: 'Forward client_user_agent captured from the user browser.',
  },
];

export type EmqBand = 'N/A' | 'Poor' | 'OK' | 'Good' | 'Great';

export interface MissingEmqParameter {
  parameter: string;
  weight: number;
  recommendation: string;
}

export interface EmqEvaluation {
  score: number;
  band: EmqBand;
  coveredParameters: string[];
  missingRecommended: MissingEmqParameter[];
}

function hasFieldValue(userData: Record<string, unknown>, field: string): boolean {
  const val = userData[field];
  if (Array.isArray(val)) {
    return val.some((item) => typeof item === 'string' && item.trim().length > 0);
  }
  if (typeof val === 'string') {
    return val.trim().length > 0;
  }
  return Boolean(val);
}

export function classifyEmqBand(score: number | null): EmqBand {
  if (score === null || Number.isNaN(score)) {
    return 'N/A';
  }
  if (score >= 8.0) {
    return 'Great';
  }
  if (score >= 6.0) {
    return 'Good';
  }
  if (score >= 4.0) {
    return 'OK';
  }
  return 'Poor';
}

export function evaluateEmq(userData: Record<string, unknown>): EmqEvaluation {
  let rawScore = 0;
  const coveredParameters: string[] = [];
  const missingRecommended: MissingEmqParameter[] = [];

  for (const spec of EMQ_WEIGHTS) {
    if (hasFieldValue(userData, spec.field)) {
      rawScore += spec.weight;
      coveredParameters.push(spec.field);
    } else {
      missingRecommended.push({
        parameter: spec.field,
        weight: spec.weight,
        recommendation: spec.recommendation,
      });
    }
  }

  const score = Number(Math.max(0, Math.min(10, rawScore)).toFixed(2));
  const band = classifyEmqBand(score);

  return {
    score,
    band,
    coveredParameters,
    missingRecommended,
  };
}
