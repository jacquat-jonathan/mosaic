import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Button, IconButton } from "../design-system/components";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { DesignSystemScope } from "./DesignSystemScope";
import "./statusMessage.css";
import { t } from "../i18n";

const CLOSE_MS = 8000;

/** Shows `useUi().message`. The live region stays mounted, because screen readers miss text that arrives with it. */
export function StatusMessage() {
  const message = useUi((s) => s.message);
  const count = useUi((s) => s.messageCount);
  const vault = useVault((s) => s.vault);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  /** What had focus before the person moved it into the message. */
  const previous = useRef<Element | null>(null);

  // A message and its action belong to the vault it was shown in.
  useEffect(() => () => useUi.getState().hideMessage(), [vault]);

  // A button that goes away with its message sends no blur or mouse event.
  useEffect(() => {
    if (!message) setHovered(false);
    setFocused(!!box.current?.contains(document.activeElement));
  }, [message]);

  useEffect(() => {
    if (!message || hovered || focused) return;
    const timer = setTimeout(() => useUi.getState().hideMessage(), CLOSE_MS);
    return () => clearTimeout(timer);
  }, [message, hovered, focused]);

  const close = () => {
    const restore = box.current?.contains(document.activeElement);
    useUi.getState().hideMessage();
    if (restore && previous.current instanceof HTMLElement && previous.current.isConnected) previous.current.focus();
  };

  return (
    <DesignSystemScope
      className={`status-message-scope${message ? " open" : ""}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) previous.current = event.relatedTarget;
        setFocused(true);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div
        ref={box}
        className={message ? `mds-notice mds-notice--${message.tone === "error" ? "error" : "neutral"}` : undefined}
      >
        <div role="status" className="status-message-text">
          {message && <span key={count}>{message.text}</span>}
        </div>
        {message?.action && (
          <Button
            variant="secondary"
            onClick={() => {
              close();
              message.action?.run();
            }}
          >
            {message.action.label}
          </Button>
        )}
        {message && (
          <IconButton label={t("Dismiss message")} onClick={close}>
            <X />
          </IconButton>
        )}
      </div>
    </DesignSystemScope>
  );
}
