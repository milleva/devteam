import { implementationSchema, type Implementation } from './schemas.js';
import type { DevelopmentTeam, EditorObservations } from './developFeature.js';
import type { ToolEvidence } from '../tools/filesystem.js';
import { errorDiagnostic } from '../utils/logger.js';

export async function executeDirect(task: string, team: DevelopmentTeam, evidence: ToolEvidence[], inspect?: () => Promise<EditorObservations>) {
  let implementation: Implementation;
  let failure: ReturnType<typeof errorDiagnostic> | undefined;
  try {
    implementation = implementationSchema.parse(await team.programmer({task,planningOnly:false,direct:true,fixRound:0,history:[]}));
  } catch (error) {
    const diagnostic = errorDiagnostic(error);
    failure = diagnostic;
    const reason = typeof diagnostic?.hint === 'string' ? diagnostic.hint : 'Programmer stopped before producing a final report.';
    implementation = {summary:reason,limitations:[reason],completedChanges:[],modifiedFiles:[],proposedChanges:[],tests:[]};
  }
  const editorState = await inspect?.().catch(()=>undefined);
  const changes = evidence.filter(event => event.mutation && event.outcome === 'succeeded');
  const propertyStates = editorState?.objects.filter(o=>o.property || o.target.startsWith('SpriteRenderer.sprite ')) ?? [];
  const allVerified = !!editorState?.objects.length && editorState.objects.every(o=>o.verified);
  const openWork = implementation.limitations.length || implementation.proposedChanges.length;
  const attempted = evidence.some(e=>['assign_sprite','set_box_collider_2d','fit_box_colliders_to_sprites'].includes(e.tool) && e.approved);
  let status:string;
  if (allVerified && !openWork && !changes.length && propertyStates.length) status = 'already_satisfied';
  else if (changes.length && allVerified && changes.every(e=>e.snapshot) && !openWork) status = 'verified_changes';
  else if (changes.length && (propertyStates.some(s=>!s.verified) || openWork && attempted)) status = 'partial_implementation';
  else status = changes.length || attempted ? 'needs_attention' : 'blocked';
  const reason = status==='blocked' ? 'No confirmed change. '+(implementation.limitations.join(' ') || evidence.findLast(e=>e.outcome==='failed')?.detail || 'Inspect availability and approval results.')
    : propertyStates.length ? propertyStates.filter(s=>s.verified).length+' of '+propertyStates.length+' component properties verified in the Editor. '+implementation.limitations.join(' ') : implementation.summary;
  return {status,reason,task,implementation,failure,editorState,confirmedChanges:changes.map(e=>e.tool+' '+e.target),requiresHumanReview:true};
}
