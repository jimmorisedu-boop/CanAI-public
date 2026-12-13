import type { PromptChatEstimate } from './promptChatTypes'
import type { ConfirmRequest } from '../../ui/confirmBus'
import { t } from '../../i18n/translate'
import type { WorkspaceBudgetQuote } from '../../../../packages/workspace-tasks/contract.js'

export function workspaceContinuationConfirmation(quote: WorkspaceBudgetQuote): ConfirmRequest {
  if (typeof quote.estimatedCostUsd !== 'number' || !Number.isFinite(quote.estimatedCostUsd) || quote.estimatedCostUsd < 0
    || !Number.isSafeInteger(quote.additionalCalls) || quote.additionalCalls < 1
    || !Number.isSafeInteger(quote.maxCalls) || quote.maxCalls < quote.additionalCalls
    || !Number.isSafeInteger(quote.maxCostMicros) || quote.maxCostMicros < 0) {
    throw new Error(t('Could not estimate task continuation'))
  }
  return {
    title: t('Continue this task for up to ${0}?', { 0: quote.estimatedCostUsd.toFixed(3) }),
    rows: [
      [t('Additional model calls'), String(quote.additionalCalls)],
      [t('Total model call limit'), String(quote.maxCalls)],
      [t('Total task cost cap'), `$${(quote.maxCostMicros / 1_000_000).toFixed(3)}`],
    ],
    detail: t('This adds a new budget to the same paused task. Completed file operations and provider requests are retained. The connected folder and project check permissions stay as previously approved.'),
    confirmLabel: t('Approve and continue'), cancelLabel: t('Keep paused'),
  }
}

export function assistantCostConfirmation(estimate: PromptChatEstimate): ConfirmRequest {
  const price = estimate.costUsd?.toFixed(3) ?? '…'
  if (estimate.workspaceAgent) {
    // Folder-image discovery is metadata-only until the person approves this
    // quote. Show the exact selected paths when bytes will be transferred;
    // ambiguous matches stay a clarification, not a hidden attachment.
    const folderImages = estimate.workspaceAgent.folderImages ?? []
    const candidates = estimate.workspaceAgent.folderImageCandidates ?? []
    const folderImageRows: [string, string][] = folderImages.length
      ? [[t('Folder image references'), `${folderImages.length}: ${folderImages.map(image => image.path).join(', ')}`]]
      : estimate.workspaceAgent.folderImageSelection === 'ambiguous' && candidates.length
        ? [[t('Folder image candidates'), String(candidates.length)]]
        : []
    const folderImageDisclosure = folderImages.length
      ? t('Only the listed folder image files are sent to the selected image-capable model after this consent. The originals stay in place. Reusing them for generation needs a separate approved media action.')
      : estimate.workspaceAgent.folderImageSelection === 'ambiguous'
        ? t('No folder image is sent yet. Name a visible image path or answer Assistant’s question before approving a visual inspection.')
        : ''
    return {
      title: t('Run a file task for ~${0}?', { 0: price }),
    rows: [
      [t(estimate.workspaceAgent.packageCycle?'Maximum preparation calls':'Maximum model calls'), String(estimate.workspaceAgent.maxCalls)],
      ...folderImageRows,
      ...(estimate.workspaceAgent.packageCycle?[[t('Maximum visual checks'),String(estimate.workspaceAgent.packageCycle.maxVisualCalls)],[t('Maximum automatic repairs'),String(estimate.workspaceAgent.packageCycle.maxRepairs)],[t('Visual and repair model'),estimate.workspaceAgent.packageCycle.modelName],[t('Total task cost cap'),'$'+(estimate.workspaceAgent.packageCycle.maxCostMicros/1_000_000).toFixed(4)]] as [string,string][]:[]),
      ...(estimate.workspaceAgent.contentPackage?[[t('Content package images'),String(estimate.workspaceAgent.contentPackage.items.length)],[t('Formats'),estimate.workspaceAgent.contentPackage.formats.join(', ')],[t('New image generations'),'0']] as [string,string][]:[]),
      ...(estimate.workspaceAgent.imageSeries ? [...(estimate.workspaceAgent.imageSeries.materialRevision?[[t('Material to revise'),estimate.workspaceAgent.imageSeries.materialRevision.path],...(estimate.workspaceAgent.imageSeries.materialRevision.caption?[[t('Linked caption'),estimate.workspaceAgent.imageSeries.materialRevision.caption.path]]:[])]:[]),[t('Image preview model'),estimate.workspaceAgent.imageSeries.items[0]!.modelName],[t('Maximum paid image previews'),String(estimate.workspaceAgent.imageSeries.items.length)],[t(estimate.workspaceAgent.imageSeries.materialRevision?'Image preview cost':'Total series preview price'),`$${(estimate.workspaceAgent.imageSeries.estimateMicros/1_000_000).toFixed(3)}`]] as [string,string][] : []),
      ...(estimate.workspaceAgent.imageEdit ? [[t('Image preview model'),estimate.workspaceAgent.imageEdit.modelName],[t('Maximum paid image previews'),'1'],[t('Image preview cost'),`$${(estimate.workspaceAgent.imageEdit.estimateMicros/1_000_000).toFixed(3)}`]] as [string,string][] : []),
      ...(estimate.workspaceAgent.execEnabled ? [[t('Maximum isolated commands'), '8'], [t('Available programs'), (estimate.workspaceAgent.programs ?? []).join(', ')], [t('Isolation'), t('Windows AppContainer · network blocked')]] as [string,string][] : []),
      ...(estimate.workspaceAgent.canvasInputs ? [[t('Canvas inputs'), String(estimate.workspaceAgent.canvasInputs)]] as [string,string][] : []),
      ...(estimate.workspaceAgent.draftEnabled ? [[t('Results'), t('Private draft · review before applying')]] as [string,string][] : estimate.workspaceAgent.canvasOutput ? [[t('Results'), t('Connected folder and original canvas')]] as [string,string][] : []),
      ...(estimate.workspaceAgent.checksEnabled ? [[t('Maximum project checks'), String(estimate.workspaceAgent.maxCheckRuns ?? 6)] as [string,string]] : []),
    ],
    detail: [
      folderImageDisclosure,
      estimate.workspaceAgent.packageCycle
      ? t('This allowance covers private preparation, visual review of original and proposed images, and limited automatic repairs of materials with findings. Each new visual check sends two images to the displayed model. No new image generation is included. Pause and restart retain paid requests. Review the complete result before manual Apply.')
      : estimate.workspaceAgent.contentPackage?.edit?.targets
      ? t('Package revisions update all selected variants and captions together with one manifest and ZIP. Review each framing and caption before Apply. Other materials and manual changes are protected; no image generation is included.')
      : estimate.workspaceAgent.contentPackage?.edit
      ? t('Package revision updates only the selected variant and caption, manifest and ZIP. Review the comparison before Apply. Other materials and manual changes are protected; no image generation is included.')
      : estimate.workspaceAgent.contentPackage
      ? t('Images are formatted locally without new image generation. Review the complete folder, captions, ZIP and new canvas copies before Apply. Original materials stay unchanged; text preparation uses the displayed model budget.')
      : estimate.workspaceAgent.imageSeries?.materialRevision
      ? t('Assistant revises one saved series material. Only the displayed image, caption and files are admitted. Review one new preview price, compare with the current version, then Apply. Other materials stay unchanged; paid requests survive restart.')
      : estimate.workspaceAgent.imageSeries
      ? t('Assistant prepares one linked image series. Review every prompt and the total price before generation, then compare and apply the cards and files together. Saved previews survive pause and restart. Selected images go to the displayed provider only after approval.')
      : estimate.workspaceAgent.imageEdit
      ? t('Assistant prepares one linked image edit. You approve its exact prompt and price in File activity before generation. Then compare the original and preview and apply the same card and file together. Original versions are retained for task Undo. The selected image goes to the displayed image provider only after approval.')
      : estimate.workspaceAgent.pathOperations
      ? t('Assistant can propose edits, renaming, moving and deleting visible files and folders in a private draft. Review the complete file, folder and canvas changes before Apply. Originals stay unchanged until then, and saved versions support task Undo. Checks run in isolation without network access or dependency installation. Relevant text and bounded logs go to the selected model provider.')
      : estimate.workspaceAgent.draftEnabled
      ? t('The assistant works in a private copy of visible project files. Canvas results are staged too. Tests and build scripts run there without network access or dependency installation. Review and apply the draft together; original files and canvas stay unchanged until then. Relevant text and bounded logs go to the selected model provider.')
      : estimate.workspaceAgent.execEnabled || estimate.workspaceAgent.canvasOutput || estimate.workspaceAgent.canvasInputs
      ? t('Selected canvas objects are copied into an isolated task folder. Available programs can process these copies without network access. Published outputs are saved in the connected folder with change history and can return to this canvas. Relevant text and bounded logs go to the selected model provider.')
      : estimate.workspaceAgent.checksEnabled
      ? t('This task may run existing test and build scripts in the project folder with your user permissions. Scripts may create files. Relevant file contents and bounded check output go to the selected model provider. No dependency installation is included.')
      : t('Assistant can search, read and save text files in the connected project folder. Relevant file contents are sent to the selected model provider. The estimate covers the limited multi-step task; images and videos require separate approval.'),
    ].filter(Boolean).join(' '),
    confirmLabel: t('Run file task · ~${0}', { 0: price }),
    }
  }
  const review = estimate.mediaReview
  if (!review) return {
    title: t('Send for ~${0}?', { 0: price }),
    detail: t("This request only pays for the assistant's response. Images and videos are launched separately by explicit command and confirmed before the expensive series."),
    confirmLabel: t('Send for ~${0}', { 0: price }),
  }
  return {
    title: t('Review the project folder for up to ${0}?', { 0: price }),
    rows: [
      ...([[t('Documents'), review.documents ?? 0], [t('Images'), review.images], [t('Video'), review.videos], [t('Audio'), review.audio]] as Array<[string, number]>).filter(([, count]) => count > 0).map(([label, count]): [string, string] => [label, String(count)]),
      ...(review.reusedFiles ? [[t('Already analyzed, not paid again'), String(review.reusedFiles)] as [string, string]] : []),
      [t('Parts / requests'), `${review.parts ?? 1} / ${review.batches}`],
      [t('Analysis models'), review.models.join(', ')],
      ...(review.unprocessedFiles ? [[t('Files that could not be read'), String(review.unprocessedFiles)] as [string, string]] : []),
    ],
    detail: t('All parts run automatically and each file gets its own report. This total ceiling includes analysis and the final answer; actual cost may be lower. Files are sent to model providers. Content generation requires a separate action.'),
    confirmLabel: t('Analyze · up to ${0}', { 0: price }),
  }
}
