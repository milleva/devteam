import { implementationSchema } from './schemas.js';
import type { DevelopmentTeam, EditorObservations } from './developFeature.js';
import type { ToolEvidence } from '../tools/filesystem.js';

export async function executeDirect(task: string, team: DevelopmentTeam, evidence: ToolEvidence[], inspect?: () => Promise<EditorObservations>) {
  const implementation = implementationSchema.parse(await team.programmer({ task, planningOnly:false, direct:true, fixRound:0, history:[] }));
  const editorState = await inspect?.();
  const changes = evidence.filter(event => event.mutation && event.outcome === 'succeeded');
  const verified = changes.length > 0 && changes.every(change => change.snapshot) &&
    !!editorState?.objects.length && editorState.objects.every(o => o.verified);
  const status = !changes.length ? 'blocked' : verified && !implementation.limitations.length && !implementation.proposedChanges.length ? 'verified_changes' : 'needs_attention';
  const reason = status === 'blocked' ? 'No confirmed change. ' + (implementation.limitations.join(' ') || 'Inspect tool availability and approval results.') : implementation.summary;
  return {status,reason,task,implementation,editorState,confirmedChanges:changes.map(e=>e.tool+' '+e.target),requiresHumanReview:true};
}
