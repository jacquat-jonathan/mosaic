import { AlarmClock, AlertTriangle, Bell, CheckCheck, CircleAlert, CircleCheck, Eye, X } from "lucide-react";
import { useState } from "react";
import { Button, IconButton, Notice } from "../design-system/components";
import { errorMessage } from "../ipc/types";
import { notificationLabel, type Notification } from "../notifications/registry";
import type { ReminderSubject } from "../notifications/reminders";
import { openBoardTask } from "../state/boardTask";
import { useNotifications } from "../state/notifications";
import { useUi } from "../state/ui";
import { ago } from "../time";
import { DesignSystemScope } from "./DesignSystemScope";
import "./notificationsView.css";
import { msg, t, tc } from "../i18n";

const icons = { info: CircleCheck, warning: AlertTriangle, error: CircleAlert };
const SNOOZES = [
  { minutes: 10, label: msg("10 min"), spoken: msg("10 minutes") },
  { minutes: 60, label: msg("1 hour"), spoken: msg("1 hour") },
];

export function NotificationsView() {
  const all = useNotifications((s) => s.all);
  const read = useNotifications((s) => s.read);
  const dismissed = useNotifications((s) => s.dismissed);
  const items = all.filter((n) => !dismissed.has(n.id));
  const unread = items.filter((n) => !read.has(n.id)).length;
  const [snoozing, setSnoozing] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null);
  const open = (n: Notification) => {
    useNotifications.getState().markRead([n.id]);
    // A Board task opens in the Board's editor; other targets are views.
    if (n.target.view === "board" && n.target.id) openBoardTask(n.target.id);
    else useUi.getState().openView(n.target.view, n.target.id);
  };
  const snooze = async (n: Notification, subject: ReminderSubject, minutes: number) => {
    setSnoozing(n.id);
    setError(null);
    try {
      await useNotifications.getState().snooze(subject, minutes);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSnoozing(null);
    }
  };
  return (
    <DesignSystemScope className="workspace-page notifications-view" role="region" aria-label={t("Notifications")}>
      <header className="notifications-heading">
        <h1>
          <Bell size={20} aria-hidden="true" /> {t("Notifications")}
        </h1>
        <div className="notifications-actions">
          <Button disabled={unread === 0} onClick={() => useNotifications.getState().markAllRead()}>
            <CheckCheck size={16} aria-hidden="true" /> {t("Mark all read")}
          </Button>
          <Button disabled={items.length === 0} onClick={() => useNotifications.getState().dismissAll()}>
            {t("Clear all")}
          </Button>
        </div>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      {items.length === 0 ? (
        <Notice>
          {t("You're all caught up. Reviews, workflow results, reminders and approaching deadlines show up here.")}
        </Notice>
      ) : (
        <ul
          className="notifications-list"
          aria-label={t("{count} notifications, {unread} unread", { count: items.length, unread })}
        >
          {items.map((n) => {
            const Icon = n.kind === "reminder" ? AlarmClock : icons[n.severity];
            const isUnread = !read.has(n.id);
            return (
              <li
                key={n.id}
                className="notification"
                data-kind={n.kind}
                data-severity={n.severity}
                data-unread={isUnread}
              >
                <Icon size={18} aria-hidden="true" className="notification-icon" />
                <button type="button" className="notification-body" onClick={() => open(n)}>
                  <span className="notification-title">
                    {isUnread && (
                      <span
                        className="notification-dot"
                        role="img"
                        aria-label={tc("an unread notification", "Unread")}
                      />
                    )}
                    {n.title}
                  </span>
                  {n.detail && <span className="notification-detail">{n.detail}</span>}
                  <span className="notification-meta">
                    {notificationLabel(n.kind)}
                    {n.kind !== "task-due-soon" && ` · ${ago(n.at)}`}
                  </span>
                </button>
                {n.reminder && (
                  <fieldset className="notification-snooze" aria-label={t("Snooze {title}", { title: n.title })}>
                    <span aria-hidden="true">{t("Snooze")}</span>
                    {SNOOZES.map(({ minutes, label, spoken }) => (
                      <Button
                        key={minutes}
                        disabled={snoozing !== null}
                        aria-label={t("Snooze {duration}", { duration: t(spoken) })}
                        title={t("Remind me again in {duration}", { duration: t(spoken) })}
                        onClick={() => void snooze(n, n.reminder as ReminderSubject, minutes)}
                      >
                        {t(label)}
                      </Button>
                    ))}
                  </fieldset>
                )}
                {isUnread && (
                  <IconButton label={t("Mark as read")} onClick={() => useNotifications.getState().markRead([n.id])}>
                    <Eye aria-hidden="true" />
                  </IconButton>
                )}
                <IconButton label={t("Dismiss")} onClick={() => useNotifications.getState().dismiss([n.id])}>
                  <X aria-hidden="true" />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
    </DesignSystemScope>
  );
}
