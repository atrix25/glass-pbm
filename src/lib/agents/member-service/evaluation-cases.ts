import caseData from '../../../../scenarios/member-service/v1.json';
import { memberServiceEvaluationSuiteSchema } from './evaluation-schema';

/** Parsed and structurally checked source-controlled evaluation labels. */
export const memberServiceEvaluationV1 = memberServiceEvaluationSuiteSchema.parse(caseData);
