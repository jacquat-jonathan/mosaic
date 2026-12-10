import { ArrowDown, ArrowUp } from "lucide-react";
import { Button, IconButton, SettingsGroup, Switch } from "../design-system/components";
import { useSettings } from "../state/settings";
import {
  canMove,
  DEFAULT_RAIL,
  isDefaultRail,
  moveBy,
  PINNED_ITEMS,
  RAIL_LABELS,
  setHidden,
  type RailItem,
} from "../rail";
import "./railSettings.css";

/** Settings › Workspace › Left bar: show, hide and reorder the bar's buttons. Settings is always shown. */
export function RailSettings() {
  const layout = useSettings((state) => state.rail);
  const save = useSettings.getState().set;
  const row = (id: RailItem, movable: boolean) => {
    const label = RAIL_LABELS[id];
    const shown = !layout.hidden.includes(id);
    return (
      <li key={id} className="rail-settings-row" data-hidden={shown ? undefined : "true"}>
        <Switch
          label={`Show ${label}`}
          checked={shown}
          onCheckedChange={(checked) => save("rail", setHidden(useSettings.getState().rail, id, !checked))}
        />
        <span className="rail-settings-label">{label}</span>
        {movable && (
          <span className="rail-settings-move">
            <IconButton
              label={`Move ${label} up`}
              disabled={!canMove(layout, id, -1)}
              onClick={() => save("rail", moveBy(useSettings.getState().rail, id, -1))}
            >
              <ArrowUp aria-hidden="true" />
            </IconButton>
            <IconButton
              label={`Move ${label} down`}
              disabled={!canMove(layout, id, 1)}
              onClick={() => save("rail", moveBy(useSettings.getState().rail, id, 1))}
            >
              <ArrowDown aria-hidden="true" />
            </IconButton>
          </span>
        )}
      </li>
    );
  };
  return (
    <SettingsGroup
      title="Left bar"
      description="App-wide · You can also drag buttons in the bar, or right-click one to move or hide it."
    >
      <ul className="rail-settings-list" aria-label="Sidebars">
        {layout.sidebar.map((id) => row(id, true))}
      </ul>
      <ul className="rail-settings-list" aria-label="Views">
        {layout.views.map((id) => row(id, true))}
      </ul>
      <ul className="rail-settings-list" aria-label="Pinned to the bottom">
        {PINNED_ITEMS.map((id) => row(id, false))}
      </ul>
      <div className="rail-settings-actions">
        <Button variant="secondary" disabled={isDefaultRail(layout)} onClick={() => save("rail", DEFAULT_RAIL)}>
          Reset left bar
        </Button>
      </div>
    </SettingsGroup>
  );
}
