import type { ManagerModel } from '../../manager.js'
import { ContinuationReviewDialog } from './ContinuationReviewDialog.js'
import { SessionExecutionReviewDialog } from './SessionExecutionReviewDialog.js'

/** First-party Host review overlays mounted once inside ManagerApp's controlled DOM. */
export function SessionReviewSurfaces(props: {
  readonly model: ManagerModel
  readonly locale: string
  readonly document: Document
}) {
  return (
    <>
      <SessionExecutionReviewDialog model={props.model} locale={props.locale} document={props.document} />
      <ContinuationReviewDialog locale={props.locale} document={props.document} />
    </>
  )
}
