import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  type DraftId,
  draftThreadHasOpenPreview,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft to `project` in place, so the pane or window that shows it keeps it and no
 * other one changes. False when it cannot move: it was sent, or it holds a key saved on its machine.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (session.environmentId !== project.environmentId &&
      pastedSecretReferenceFiles(store.getComposerDraft(draftId)?.prompt ?? "").length > 0)
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
    project,
    selectProjectGroupingSettings(getClientSettings()),
  );
  const projectDraft = store.getDraftSessionByLogicalProjectKey(
    logicalProjectKey,
    session.group?.id,
  );
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
    // An empty draft's browser tabs can be reached only while it stays the project's draft.
    unmapped:
      projectDraft !== null &&
      projectDraft.draftId !== draftId &&
      draftThreadHasOpenPreview(projectDraft),
  });
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
