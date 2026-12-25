/**
 * lib/lucideIcons.js
 * Stands in for 'lucide' in the build (vite.config.js alias): the same
 * createIcons, with `icons` holding only the icons KUA draws instead of all
 * ~1,900 (about 360 KB less to parse on every start and reload).
 *
 * An icon used in a template, a map or a ternary must be listed here: the
 * lucideIcons test scans the sources and names any icon that is missing.
 */
import {
  Loader, PlugZap, Leaf, Flame, Shuffle,
  Activity, AlertTriangle, Archive, ArrowDown, ArrowDownLeft, ArrowDownToLine, ArrowLeft,
  ArrowRight, ArrowUpNarrowWide, ArrowUpRight, Badge, BadgeCheck, Bell, BellRing, BookmarkCheck,
  BookmarkPlus, Bot, Box, Boxes, Braces, BrainCircuit, Bug, Bus, Cable, CalendarClock, Camera, Cat,
  ChartNoAxesCombined, Check, CheckCheck, CheckCircle2, ChevronDown, ChevronRight, ChevronUp,
  ChevronsDown, ChevronsUp, CircleAlert, CircleDashed, CircleHelp, Clipboard, ClipboardPaste,
  Clock, ClockAlert, Cloud, CloudCog, CloudDownload, CloudSync, CloudUpload, Code, Code2, Columns, Columns3, Command,
  Container, Copy, CornerDownRight, Cpu, Currency, Database, DatabaseZap, Delete, Download, Edit, Engine, Eraser,
  ExternalLink, Eye, EyeOff, File, FileCode, FileCode2, FileCog, FileDown, FileKey, FileSearch,
  FileText, FileUp, Filter, FilterX, Focus, Folder, FolderOpen, Form, FormInput, FunctionSquare,
  FolderSearch, FolderTree, Gauge, GitBranch, GitCommitHorizontal, GitCompareArrows, GitMerge, GitPullRequestArrow, Globe, Grab, Group, HardDrive,
  Hash, Heart, HeartPulse, HelpCircle, History, Image, Import, Inbox, Info, Key, KeyRound,
  Lambda, Languages, Layers, Layers3, Lens, Layout, LayoutDashboard, LayoutList, Lightbulb, Link, Link2, List, ListChecks,
  ListEnd, ListPlus, ListRestart, Loader2, LoaderCircle, Lock, LockOpen, Logs, Map, Maximize, Maximize2, Megaphone, Menu, Minimize2,
  MessageCircle, MessageSquare, MessagesSquare, Minus, Monitor, Moon, Mouse, MousePointer2, Network, Option, PackagePlus,
  Palette, PanelRight, PanelsTopLeft, Pause, Pencil, Percent, Play, PlayCircle, Plug, Plus, PlusCircle, Pointer,
  Printer, Radar, Radio, RadioTower, Ratio, Receipt, RefreshCw, Regex, Replace, Rocket, RotateCcw, Route,
  RouteOff, Rows3, Save, Scaling, Scan, ScanSearch, Scroll, ScrollText, Search, Send, Server,
  ServerCog, Settings, Shapes, SquareArrowOutUpRight, Shell, Shield, ShieldAlert, Siren, ShieldCheck, ShieldUser, ShipWheel,
  Sidebar, Signature, SlidersHorizontal, Space, Sparkles, Split, Square, SquareActivity,
  SquareFunction, SquarePlus, SquareTerminal, Star, Sun, SunMoon, Summary, Table, Table2, TableProperties,
  Tag, Tags, Target, Terminal, TerminalSquare, Text, Timeline, Timer, Trash2, Triangle, TriangleAlert, Type,
  Undo2, Unlink, Unlock, Upload, User, UserRound, Users, Verified, View, Volume, Waypoints, Webhook, Workflow, Wrench,
  WrapText, X, XCircle, Zap, ZoomIn, ZoomOut,
} from 'lucide-source'

export { createIcons } from 'lucide-source'

export const icons = {
  Loader, PlugZap, Leaf, Flame, Shuffle,
  Activity, AlertTriangle, Archive, ArrowDown, ArrowDownLeft, ArrowDownToLine, ArrowLeft,
  ArrowRight, ArrowUpNarrowWide, ArrowUpRight, Badge, BadgeCheck, Bell, BellRing, BookmarkCheck,
  BookmarkPlus, Bot, Box, Boxes, Braces, BrainCircuit, Bug, Bus, Cable, CalendarClock, Camera, Cat,
  ChartNoAxesCombined, Check, CheckCheck, CheckCircle2, ChevronDown, ChevronRight, ChevronUp,
  ChevronsDown, ChevronsUp, CircleAlert, CircleDashed, CircleHelp, Clipboard, ClipboardPaste,
  Clock, ClockAlert, Cloud, CloudCog, CloudDownload, CloudSync, CloudUpload, Code, Code2, Columns, Columns3, Command,
  Container, Copy, CornerDownRight, Cpu, Currency, Database, DatabaseZap, Delete, Download, Edit, Engine, Eraser,
  ExternalLink, Eye, EyeOff, File, FileCode, FileCode2, FileCog, FileDown, FileKey, FileSearch,
  FileText, FileUp, Filter, FilterX, Focus, Folder, FolderOpen, Form, FormInput, FunctionSquare,
  FolderSearch, FolderTree, Gauge, GitBranch, GitCommitHorizontal, GitCompareArrows, GitMerge, GitPullRequestArrow, Globe, Grab, Group, HardDrive,
  Hash, Heart, HeartPulse, HelpCircle, History, Image, Import, Inbox, Info, Key, KeyRound,
  Lambda, Languages, Layers, Layers3, Lens, Layout, LayoutDashboard, LayoutList, Lightbulb, Link, Link2, List, ListChecks,
  ListEnd, ListPlus, ListRestart, Loader2, LoaderCircle, Lock, LockOpen, Logs, Map, Maximize, Maximize2, Megaphone, Menu, Minimize2,
  MessageCircle, MessageSquare, MessagesSquare, Minus, Monitor, Moon, Mouse, MousePointer2, Network, Option, PackagePlus,
  Palette, PanelRight, PanelsTopLeft, Pause, Pencil, Percent, Play, PlayCircle, Plug, Plus, PlusCircle, Pointer,
  Printer, Radar, Radio, RadioTower, Ratio, Receipt, RefreshCw, Regex, Replace, Rocket, RotateCcw, Route,
  RouteOff, Rows3, Save, Scaling, Scan, ScanSearch, Scroll, ScrollText, Search, Send, Server,
  ServerCog, Settings, Shapes, SquareArrowOutUpRight, Shell, Shield, ShieldAlert, Siren, ShieldCheck, ShieldUser, ShipWheel,
  Sidebar, Signature, SlidersHorizontal, Space, Sparkles, Split, Square, SquareActivity,
  SquareFunction, SquarePlus, SquareTerminal, Star, Sun, SunMoon, Summary, Table, Table2, TableProperties,
  Tag, Tags, Target, Terminal, TerminalSquare, Text, Timeline, Timer, Trash2, Triangle, TriangleAlert, Type,
  Undo2, Unlink, Unlock, Upload, User, UserRound, Users, Verified, View, Volume, Waypoints, Webhook, Workflow, Wrench,
  WrapText, X, XCircle, Zap, ZoomIn, ZoomOut,
}
