import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

// A small menu that opens under its button and closes on anything else.
// Rendered at the document root so no panel can clip it.

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onSelect: () => void;
}

export function MenuButton({
  label,
  children,
  items,
  className = "icon-btn",
  align = "right",
  textual = false,
}: {
  label: string;
  children: ReactNode;
  items: (MenuItem | "separator")[];
  className?: string;
  /** Which edge of the button the menu lines up with. */
  align?: "left" | "right";
  /** The button shows its own words: they are its name, and `label` is only a hint. */
  textual?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right?: number; left?: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    setPos(align === "left" ? { top: r.bottom + 6, left: Math.max(8, r.left) } : { top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    const first = menu.current?.querySelector("button");
    first?.focus();
    const close = (e: Event): void => {
      if (e instanceof KeyboardEvent) {
        if (e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
          button.current?.focus();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const all = [...(menu.current?.querySelectorAll("button") ?? [])];
          const i = all.indexOf(document.activeElement as HTMLButtonElement);
          all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
        }
        return;
      }
      if (menu.current?.contains(e.target as Node) || button.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      <button ref={button} className={className} aria-label={textual ? undefined : label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {children}
      </button>
      {open && pos
        ? createPortal(
            <div ref={menu} className="menu" role="menu" style={pos}>
              {items.map((it, i) =>
                it === "separator" ? (
                  <hr key={i} />
                ) : (
                  <button
                    key={it.label}
                    role="menuitem"
                    className={it.danger ? "danger" : undefined}
                    onClick={() => {
                      setOpen(false);
                      it.onSelect();
                    }}
                  >
                    {it.icon}
                    {it.label}
                  </button>
                ),
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
