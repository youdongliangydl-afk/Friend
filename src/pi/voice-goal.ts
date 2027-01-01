import { Type, type Static } from 'typebox';

// A proposal for the existing review card. The host owns the selected goal,
// its version and the actual confirmation; cancellation is never a proposal.
const local = Type.Optional(Type.String({pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$'}));
export const voiceGoalSchema = Type.Object({
  operation:Type.Enum(['create','change'],{type:'string'}),
  title:Type.Optional(Type.String({minLength:1,maxLength:120})),
  targetCount:Type.Optional(Type.Integer({minimum:1,maximum:99})),
  deadline:local,
  followup:Type.Optional(Type.Enum(['once','periodic','progress'],{type:'string'})),
  cadenceDays:Type.Optional(Type.Integer({minimum:1,maximum:3650})),
  due:local,
  stages:Type.Optional(Type.Array(Type.String({minLength:1,maxLength:120}),{maxItems:12})),
},{additionalProperties:false});
export type VoiceGoal = Static<typeof voiceGoalSchema>;
