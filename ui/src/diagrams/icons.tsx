// Icons for diagrams (bundled Lucide icons: network, cloud, status and everyday ones): a card's "icon" draws above its label.
// The names are listed in crates/mosaic-core/src/diagram_format.json.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Bell,
  Bot,
  Box,
  Building2,
  Calendar,
  ChartLine,
  CircleCheck,
  Clock,
  Cloud,
  Code,
  Container,
  Cpu,
  CreditCard,
  Database,
  File,
  Flag,
  GitBranch,
  Globe,
  HardDrive,
  Heart,
  Info,
  Key,
  Laptop,
  Lightbulb,
  Lock,
  Mail,
  MessageSquare,
  Monitor,
  Network,
  Printer,
  Rocket,
  Router,
  Search,
  Server,
  Settings,
  Shield,
  ShoppingCart,
  Smartphone,
  SquareTerminal,
  Star,
  Target,
  TriangleAlert,
  User,
  Users,
  Webhook,
  Wifi,
  Workflow,
  Zap,
  type LucideIcon,
} from "lucide-react";
import format from "../../../crates/mosaic-core/src/diagram_format.json";

export const ICONS: Record<string, LucideIcon> = {
  server: Server,
  database: Database,
  cloud: Cloud,
  laptop: Laptop,
  smartphone: Smartphone,
  monitor: Monitor,
  router: Router,
  network: Network,
  wifi: Wifi,
  globe: Globe,
  shield: Shield,
  lock: Lock,
  key: Key,
  user: User,
  users: Users,
  building: Building2,
  mail: Mail,
  message: MessageSquare,
  bell: Bell,
  "credit-card": CreditCard,
  cpu: Cpu,
  "hard-drive": HardDrive,
  container: Container,
  box: Box,
  file: File,
  workflow: Workflow,
  star: Star,
  heart: Heart,
  check: CircleCheck,
  alert: TriangleAlert,
  info: Info,
  lightbulb: Lightbulb,
  rocket: Rocket,
  code: Code,
  terminal: SquareTerminal,
  "git-branch": GitBranch,
  calendar: Calendar,
  clock: Clock,
  settings: Settings,
  search: Search,
  zap: Zap,
  flag: Flag,
  target: Target,
  chart: ChartLine,
  api: Webhook,
  bot: Bot,
  "shopping-cart": ShoppingCart,
  printer: Printer,
};

/** Icon names, in the order of the format file (which also holds their SVG for the Rust renderer). */
export const ICON_NAMES = Object.keys(format.icons);
/** The icon for a name read from a file; only the icons above, never inherited keys like "constructor". */
export const iconOf = (name: unknown): LucideIcon | undefined =>
  typeof name === "string" && Object.hasOwn(ICONS, name) ? ICONS[name] : undefined;
export const iconLabel = (name: string) => name[0].toUpperCase() + name.slice(1).replace(/-/g, " ");

/** The icon as standalone SVG markup, for exports. */
export function iconMarkup(name: string, color: string, size: number): string | null {
  const icon = iconOf(name);
  return icon ? renderToStaticMarkup(createElement(icon, { size, color, strokeWidth: 1.75 })) : null;
}
