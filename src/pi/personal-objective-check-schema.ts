import { Type, type Static } from 'typebox';

const text = (maxLength: number, description: string) => Type.String({ minLength: 1, maxLength, description });
const taskId = text(100, 'Exact taskId within this delegation.');
const reference = Type.Object({
  taskId,
  version: text(240, 'Exact file, input or accepted body version from task_inspect. Never a path or a title.'),
  quote: Type.Optional(text(360, 'Short literal excerpt in the cited version. Omit for a snapshot without readable text.')),
  page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000, description: 'Page of an inspected excerpt only.' })),
  subject: Type.Optional(text(40, 'Short user-facing subject of this input. Never include internal task titles or identifiers.')),
  disposition: Type.Optional(Type.Union([Type.Literal('adopted'), Type.Literal('superseded')], {
    description: 'Only for a quoted input after the user decided. Indicate how that input relates to the confirmed decision. Omit if unclear.',
  })),
  limitationIndex: Type.Optional(Type.Integer({minimum: 1, maximum: 12,
    description: 'For an input quote supporting a specific limitation instead of the conclusion. 1-based index into limitations.'})),
  key: Type.Optional(text(100, 'Use the same key only for the same measure, period, unit and scope across sources and results.')),
  value: Type.Optional(text(120, 'Exact value in the quoted text. Give key, value and quote together.')),
  aggregate: Type.Optional(Type.Object({
    operation: Type.Union([Type.Literal('count'), Type.Literal('distinct'), Type.Literal('sum')]),
    column: Type.Optional(text(128, 'Exact column heading for distinct or sum. Omit for count.')),
  }, { additionalProperties: false, description: 'With key, instead of value and quote. Recompute from the full original CSV, TSV or flat JSON array.' })),
}, { additionalProperties: false });
const issue = Type.Object({
  kind: Type.Union([Type.Literal('repair'), Type.Literal('choice'), Type.Literal('missing')]),
  detail: text(360, 'Specific gap and its impact. Repair only a supported, correctable omission in the existing scope.'),
  taskId: Type.Optional(taskId),
}, { additionalProperties: false });

export const objectiveReviewSchema = Type.Object({
  conclusion: text(1200, 'One answer to the current user objective, grounded in the cited versions. Do not list individual task reports or internal steps.'),
  basis: Type.Array(reference, { minItems: 1, maxItems: 64, description: 'Cover every required result. Cite corresponding input evidence for comparisons.' }),
  limitations: Type.Optional(Type.Array(text(360, 'Non-blocking limits on what these results establish.'), { maxItems: 12 })),
  nextStep: Type.Optional(text(360, 'A useful suggestion for the user. This does not authorize further action.')),
  issues: Type.Optional(Type.Array(issue, { maxItems: 16, description: 'Blocking gaps only. Name the affected taskId for repair. Use missing for required material and choice for a user decision.' })),
}, { additionalProperties: false, description: 'Review the whole objective on the last ordinary review. Cross-check conflicting statements, missing requirements, and scope. Use only current evidence.' });

export type ObjectiveReview = Static<typeof objectiveReviewSchema>;
