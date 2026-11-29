import type { ReactNode, SVGProps } from "react";

// One icon set, drawn for this app: 16px box, 1.5px round strokes, no fills.

type P = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 16, children, ...rest }: P & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

/** The front desk: a tray things are dropped into. */
export const DeskIcon = (p: P) => (
  <Icon {...p}>
    <path d="M2 9.5 3.6 3.6A1 1 0 0 1 4.56 3h6.88a1 1 0 0 1 .96.6L14 9.5" />
    <path d="M2 9.5h3.2a.8.8 0 0 1 .76.55 2.15 2.15 0 0 0 4.08 0 .8.8 0 0 1 .76-.55H14V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V9.5Z" />
  </Icon>
);

/** Needs you: a raised hand would be literal; this is a point that wants an answer. */
export const NeedsIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.6" />
    <path d="M8 5v3.4" />
    <path d="M8 10.9v.1" />
  </Icon>
);

export const OrgIcon = (p: P) => (
  <Icon {...p}>
    <rect x="5.6" y="1.8" width="4.8" height="3.4" rx="0.9" />
    <rect x="1.6" y="10.8" width="4.8" height="3.4" rx="0.9" />
    <rect x="9.6" y="10.8" width="4.8" height="3.4" rx="0.9" />
    <path d="M8 5.2V8M4 10.8V9a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v1.8" />
  </Icon>
);

export const PlusIcon = (p: P) => (
  <Icon {...p}>
    <path d="M8 3.2v9.6M3.2 8h9.6" />
  </Icon>
);

export const SettingsIcon = (p: P) => (
  <Icon {...p}>
    <path d="M2.5 4.6h6.2M11.8 4.6h1.7M2.5 11.4h1.7M7.3 11.4h6.2" />
    <circle cx="10.2" cy="4.6" r="1.6" />
    <circle cx="5.8" cy="11.4" r="1.6" />
  </Icon>
);

export const SendIcon = (p: P) => (
  <Icon {...p} strokeWidth="1.8">
    <path d="M8 12.6V3.6M4.2 7.2 8 3.4l3.8 3.8" />
  </Icon>
);

export const ClipIcon = (p: P) => (
  <Icon {...p}>
    <path d="m13.2 7.6-5 5a3.1 3.1 0 0 1-4.4-4.4l5.3-5.3a2.07 2.07 0 0 1 2.93 2.93L6.8 11.1a1.03 1.03 0 0 1-1.46-1.46l4.6-4.6" />
  </Icon>
);

export const TerminalIcon = (p: P) => (
  <Icon {...p}>
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6" />
    <path d="m4.6 6.2 2 1.8-2 1.8M8.4 10h2.8" />
  </Icon>
);

export const CloseIcon = (p: P) => (
  <Icon {...p}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Icon>
);

export const MoreIcon = (p: P) => (
  <Icon {...p} strokeWidth="2">
    <path d="M3.4 8h.01M8 8h.01M12.6 8h.01" />
  </Icon>
);

export const CheckIcon = (p: P) => (
  <Icon {...p} strokeWidth="1.7">
    <path d="m3.4 8.4 3 3 6.2-6.6" />
  </Icon>
);

export const ArrowIcon = (p: P) => (
  <Icon {...p}>
    <path d="M3 8h9.4M8.8 4.2 12.6 8l-3.8 3.8" />
  </Icon>
);

/** A fresh context: the same lead, starting over on the ledger. */
export const RenewIcon = (p: P) => (
  <Icon {...p}>
    <path d="M13.2 8a5.2 5.2 0 0 1-9.36 3.1M2.8 8a5.2 5.2 0 0 1 9.36-3.1" />
    <path d="M12.6 2.4v2.8H9.8M3.4 13.6v-2.8h2.8" />
  </Icon>
);

export const SleepIcon = (p: P) => (
  <Icon {...p}>
    <path d="M13 9.6A5.4 5.4 0 0 1 6.4 3a5.4 5.4 0 1 0 6.6 6.6Z" />
  </Icon>
);

export const WakeIcon = (p: P) => (
  <Icon {...p}>
    <path d="M5 3.4v9.2l7.4-4.6L5 3.4Z" />
  </Icon>
);

export const FolderIcon = (p: P) => (
  <Icon {...p}>
    <path d="M2 4.6A1.3 1.3 0 0 1 3.3 3.3h2.9l1.5 1.6h5A1.3 1.3 0 0 1 14 6.2v5.3a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 11.5V4.6Z" />
  </Icon>
);

export const BranchIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="4.6" cy="3.8" r="1.5" />
    <circle cx="4.6" cy="12.2" r="1.5" />
    <circle cx="11.4" cy="5.6" r="1.5" />
    <path d="M4.6 5.3v5.4M11.4 7.1c0 2.2-2.2 2.6-4.4 2.9-1.3.2-2.4.5-2.4 1.2" />
  </Icon>
);

export const ImageIcon = (p: P) => (
  <Icon {...p}>
    <rect x="2" y="2.8" width="12" height="10.4" rx="1.6" />
    <circle cx="5.8" cy="6.4" r="1.1" />
    <path d="m2.6 11.6 3.3-3.2 2.4 2.3 1.9-1.8 3.2 3" />
  </Icon>
);

export const NudgeIcon = (p: P) => (
  <Icon {...p}>
    <path d="M2.6 8h6.8M6.8 5.2 9.6 8l-2.8 2.8M12.8 3.6v8.8" />
  </Icon>
);

/** A gate: closed, passing, or passed, depending on the row's colour. */
export const GateIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.6" />
  </Icon>
);

export const GatePassIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.6" />
    <path d="m5.5 8.2 1.8 1.8 3.3-3.6" />
  </Icon>
);

export const GateFailIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.6" />
    <path d="m6 6 4 4M10 6l-4 4" />
  </Icon>
);

export const GateWaitIcon = (p: P) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="5.6" />
    <path d="M8 5v3.2l2 1.3" />
  </Icon>
);

export const PencilIcon = (p: P) => (
  <Icon {...p}>
    <path d="m10.6 2.8 2.6 2.6-7.4 7.4-3.2.6.6-3.2 7.4-7.4Z" />
  </Icon>
);

export const StopIcon = (p: P) => (
  <Icon {...p}>
    <rect x="4" y="4" width="8" height="8" rx="1.4" />
  </Icon>
);

export const PlugIcon = (p: P) => (
  <Icon {...p}>
    <path d="M5.6 2v3M10.4 2v3M3.8 5h8.4v2.4a4.2 4.2 0 0 1-8.4 0V5ZM8 11.6V14" />
  </Icon>
);

export const ChevronIcon = (p: P) => (
  <Icon {...p}>
    <path d="m4 6 4 4 4-4" />
  </Icon>
);

export const HomeIcon = (p: P) => (
  <Icon {...p}>
    <path d="M2.6 7.4 8 2.8l5.4 4.6V13a.8.8 0 0 1-.8.8H9.8V10H6.2v3.8H3.4a.8.8 0 0 1-.8-.8V7.4Z" />
  </Icon>
);
