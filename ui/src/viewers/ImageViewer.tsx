import { useEffect, useState } from "react";
import { fileUrl } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { useVault } from "../state/vault";
import { Button, Notice } from "../design-system/components";
import { DesignSystemScope } from "../views/DesignSystemScope";
import "./documentStates.css";
import { t } from "../i18n";

export function ImageViewer({ path }: { path: string }) {
  const root = useVault((s) => s.vault?.root);
  const [retry, setRetry] = useState(0);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    setUrl(null);
    setError(null);
    setLoaded(false);
    void fileUrl(path).then(
      (value) => {
        if (!live || useVault.getState().vault?.root !== root) return;
        setUrl(
          retry && !value.startsWith("data:")
            ? `${value}${value.includes("?") ? "&" : "?"}mosaic-retry=${retry}`
            : value,
        );
      },
      (cause) => {
        if (live && useVault.getState().vault?.root === root) setError(errorMessage(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [path, root, retry]);
  if (error)
    return (
      <DesignSystemScope className="document-state">
        <Notice tone="error">{t("Couldn't open this image: {error}", { error })}</Notice>
        <div>
          <Button variant="secondary" onClick={() => setRetry((n) => n + 1)}>
            {t("Retry image")}
          </Button>
        </div>
      </DesignSystemScope>
    );
  return (
    <div className="image-preview">
      {!loaded && (
        <DesignSystemScope className="document-state">
          <Notice>{t("Loading image…")}</Notice>
        </DesignSystemScope>
      )}
      {url && (
        <div
          className="image-viewer"
          role="region"
          aria-label={t("Image preview: {path}", { path })}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
          tabIndex={0}
          style={loaded ? undefined : { display: "none" }}
        >
          {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
          <img
            key={`${root}:${path}:${retry}`}
            src={url}
            alt={path}
            onLoad={() => {
              if (useVault.getState().vault?.root === root) setLoaded(true);
            }}
            onError={() => {
              if (useVault.getState().vault?.root === root) setError(path);
            }}
          />
        </div>
      )}
    </div>
  );
}
