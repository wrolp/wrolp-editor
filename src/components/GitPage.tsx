import type { GitController } from "../hooks/useGit";
import { t } from "../lib/i18n";
import type { GitLogEntry } from "../lib/tauri";

interface Props {
  git: GitController;
  /** The repository the group has selected; the page follows it rather than holding its own. */
  repoRoot: string | null;
  repoName: string;
  /** Open one commit's changed files as a tab, the same view the sidebar opens. */
  onOpenCommit: (entry: GitLogEntry) => void;
  onOpenLocalSettings: (root: string) => void;
  /** Fall back to the Source Control sidebar, which is where the everyday actions live. */
  onOpenSourcePanel: () => void;
}

/**
 * The full-width Git management page.
 *
 * This first version is a reading surface: the history and the branch list, both driven by the
 * same `useGit` controller the sidebar uses, so there is one poller and one answer. Writing
 * (merge, tag, stash, reset, remote details) is not wired here yet — the page says so rather
 * than offering buttons that would only duplicate the sidebar.
 */
export default function GitPage({
  git,
  repoRoot,
  repoName,
  onOpenCommit,
  onOpenLocalSettings,
  onOpenSourcePanel,
}: Props) {
  const head = git.status?.repo.head ?? null;
  const branch = head
    ? head.unborn
      ? (head.branch ?? t("git.unborn"))
      : head.detached
        ? `${t("git.detached")} ${head.short ?? ""}`.trim()
        : (head.branch ?? "HEAD")
    : "";

  return (
    <div className="git-page">
      <div className="git-page-bar">
        <span className="git-page-repo" title={repoRoot ?? undefined}>
          {repoName || t("git.pageNoRepo")}
        </span>
        {head && <span className="git-page-branch">{branch}</span>}
        {head && (head.ahead > 0 || head.behind > 0) && (
          <span className="git-page-sync">
            ↑{head.ahead} ↓{head.behind}
          </span>
        )}
        {git.status && git.status.repo.state !== "clean" && (
          <span className="git-page-state">{git.status.repo.state}</span>
        )}
        <span className="git-page-spacer" />
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || !!git.busy}
          onClick={() => void git.fetchRemote(null)}
        >
          {t("git.fetch")}
        </button>
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || !!git.busy}
          onClick={() => void git.pullRemote(null)}
        >
          {t("git.pull")}
        </button>
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot || !!git.busy}
          onClick={() => void git.pushRemote(null)}
        >
          {t("git.push")}
        </button>
        <button
          type="button"
          className="git-page-action"
          disabled={!repoRoot}
          onClick={() => void git.refresh()}
        >
          {t("git.refresh")}
        </button>
        <button type="button" className="git-page-action" onClick={onOpenSourcePanel}>
          {t("git.pageSourcePanel")}
        </button>
      </div>

      {!repoRoot ? (
        <div className="git-page-empty">
          <div className="git-page-empty-title">{t("git.pageNoRepo")}</div>
          <button type="button" className="git-page-action" onClick={onOpenSourcePanel}>
            {t("git.pageSourcePanel")}
          </button>
        </div>
      ) : (
        <div className="git-page-body">
          <div className="git-page-nav">
            {/* Both lists are on screen at once, so the nav is a pair of counts rather than a
                switch: nothing here can hide the other view without a reason to. */}
            <div className="git-page-nav-row active">
              {t("git.pageHistory")}
              <span className="git-page-count">{git.log.length}</span>
            </div>
            <div className="git-page-nav-row">
              {t("git.pageBranches")}
              <span className="git-page-count">{git.branches.length}</span>
            </div>
            <span className="git-page-spacer" />
            <button
              type="button"
              className="git-page-nav-row"
              onClick={() => onOpenLocalSettings(repoRoot)}
            >
              {t("git.local.settings")}
            </button>
          </div>

          <div className="git-page-main">
            <div className="git-page-section-title">{t("git.pageHistory")}</div>
            <div className="git-page-list">
              {git.log.length === 0 && (
                <div className="git-page-note">
                  {git.logLoading ? t("git.pageLoading") : t("git.pageEmptyHistory")}
                </div>
              )}
              {git.log.map((entry) => (
                <button
                  type="button"
                  key={entry.oid}
                  className="git-page-row git-page-commit"
                  onClick={() => onOpenCommit(entry)}
                  title={entry.summary || entry.message}
                >
                  <span className="git-page-oid">{entry.short}</span>
                  <span className="git-page-summary">{entry.summary || t("git.noMessage")}</span>
                  <span className="git-page-refs">
                    {entry.refs.map((ref) => (
                      <span key={`${ref.kind}:${ref.name}`} className={`git-page-ref ${ref.kind}`}>
                        {ref.name}
                      </span>
                    ))}
                  </span>
                  <span className="git-page-author">{entry.author}</span>
                </button>
              ))}
              {git.logHasMore && (
                <button
                  type="button"
                  className="git-page-more"
                  disabled={git.logLoading}
                  onClick={() => void git.loadLog(true)}
                >
                  {t("git.pageLoadMore")}
                </button>
              )}
            </div>

            <div className="git-page-section-title">{t("git.pageBranches")}</div>
            <div className="git-page-list">
              {git.branches.length === 0 && (
                <div className="git-page-note">{t("git.pageEmptyBranches")}</div>
              )}
              {git.branches.map((item) => (
                <div
                  // A local and a remote branch can share a name, so the pair is the key.
                  key={`${item.remote ? "r" : "l"}:${item.name}`}
                  className={`git-page-row${item.current ? " current" : ""}`}
                >
                  <span className="git-page-branch-name">
                    {item.current ? "● " : ""}
                    {item.name}
                  </span>
                  {item.upstream && <span className="git-page-upstream">{item.upstream}</span>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="git-page-status">
        {git.error ??
          (git.loading ? t("git.pageLoading") : t("git.pageReadOnlyNote"))}
      </div>
    </div>
  );
}
