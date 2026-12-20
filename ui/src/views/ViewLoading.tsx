import { t } from "../i18n";
/**
 * What a pane shows for the moment a view's code is being fetched (views that most launches never
 * open are loaded on first use): nothing visible, so there is no flash, but announced as busy.
 */
export function ViewLoading() {
  return <div className="view-loading" role="status" aria-busy="true" aria-label={t("Loading…")} />;
}
