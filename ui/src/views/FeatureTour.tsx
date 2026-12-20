import { useRef } from "react";
import { Bot, CalendarDays, FolderOpen, type LucideIcon, PenLine, Search, Shapes } from "lucide-react";
import { Button, Dialog } from "../design-system/components";
import { closeTour, useTour } from "../state/tour";
import { DesignSystemScope } from "./DesignSystemScope";
import "./featureTour.css";
import { msg, t, type MessageKey } from "../i18n";

interface Slide {
  icon: LucideIcon;
  title: MessageKey;
  body: MessageKey;
  points: MessageKey[];
}

export const SLIDES: Slide[] = [
  {
    icon: FolderOpen,
    title: msg("Welcome to Mosaic"),
    body: msg("A local-first knowledge base for your Markdown notes. Your notes stay ordinary files on your Mac."),
    points: [
      msg("Open any folder as a vault. Existing Obsidian vaults work as they are."),
      msg("Nothing is uploaded and there is no telemetry."),
      msg("Deleted files go to the macOS Trash, and each file keeps a history you can restore."),
    ],
  },
  {
    icon: PenLine,
    title: msg("Write and link"),
    body: msg("Notes render as you type, so you write Markdown and read formatted text in the same place."),
    points: [
      msg("Type [[ to link another note. Renaming a note updates its links everywhere."),
      msg("Math, Mermaid diagrams, tables and task lists render in place."),
      msg("Start notes from your own templates, and turn on daily notes to open today's with ⌘⇧D."),
    ],
  },
  {
    icon: Search,
    title: msg("Find anything"),
    body: msg("Everything in the vault is indexed for search, and you can work on several notes at once."),
    points: [
      msg("⌘O opens any file by name, and ⌘P runs any command."),
      msg("⌘⇧F searches the text of every note."),
      msg("Open notes in tabs and split panes with ⌘\\ to compare them side by side."),
    ],
  },
  {
    icon: Shapes,
    title: msg("Think visually"),
    body: msg("Some ideas fit better on a canvas than in a list."),
    points: [
      msg("Canvas boards (Obsidian's format) arrange notes, cards and links freely."),
      msg("Excalidraw drawings, Vega-Lite charts and Graphviz graphs live next to your notes."),
      msg("HTML, PDF and CSV files open in their own viewers."),
    ],
  },
  {
    icon: CalendarDays,
    title: msg("Plan your work"),
    body: msg("The Plan tab turns your projects into epics and tasks, scheduled on a calendar."),
    points: [
      msg("Track epics and tasks on the Board."),
      msg("Schedule work sessions and events on the Calendar."),
      msg("Import and export .ics files, or subscribe to other calendars."),
    ],
  },
  {
    icon: Bot,
    title: msg("Work with AI"),
    body: msg("The AI tab connects Claude to your vault, and you review what it changes."),
    points: [
      msg("Chat about your notes, and run workflows on a schedule or when something happens."),
      msg("Connect Claude Code or Claude Desktop through Mosaic's MCP server and mosaic CLI."),
      msg("Find these in Settings › AI, or run “Connect AI” from the command palette."),
    ],
  },
];

/** Shown on a new install's first launch, and from "Show feature tour". Mounted once by the app. */
export function FeatureTour() {
  const open = useTour((s) => s.open);
  if (!open) return null;
  return <TourDialog />;
}

function TourDialog() {
  const step = useTour((s) => Math.min(s.step, SLIDES.length - 1));
  const next = useRef<HTMLButtonElement>(null);
  const slide = SLIDES[step];
  const last = step === SLIDES.length - 1;
  const go = (to: number) => {
    useTour.setState({ step: to });
    next.current?.focus({ preventScroll: true });
  };
  const Icon = slide.icon;
  return (
    <DesignSystemScope>
      <Dialog
        open
        size="wide"
        title={t(slide.title)}
        description={t(slide.body)}
        onClose={closeTour}
        initialFocusRef={next}
        actions={
          <>
            <span className="feature-tour-count" aria-live="polite">
              {t("{step} of {count}", { step: step + 1, count: SLIDES.length })}
            </span>
            {!last && (
              <Button variant="quiet" onClick={closeTour}>
                {t("Skip tour")}
              </Button>
            )}
            {step > 0 && (
              <Button variant="secondary" onClick={() => go(step - 1)}>
                {t("Back")}
              </Button>
            )}
            <Button ref={next} variant="primary" onClick={() => (last ? closeTour() : go(step + 1))}>
              {last ? t("Get started") : t("Next")}
            </Button>
          </>
        }
      >
        <div className="feature-tour">
          <div className="feature-tour-icon" aria-hidden="true">
            <Icon />
          </div>
          <ul>
            {slide.points.map((point, index) => (
              <li key={index}>{t(point)}</li>
            ))}
          </ul>
          <div className="feature-tour-dots" aria-hidden="true">
            {SLIDES.map((_, index) => (
              <span key={index} data-active={index === step || undefined} />
            ))}
          </div>
        </div>
      </Dialog>
    </DesignSystemScope>
  );
}
