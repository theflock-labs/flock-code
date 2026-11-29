import { Fragment, memo, type ReactNode } from "react";
import { api } from "../bridge";

// What a lead writes, drawn: paragraphs, lists, code, emphasis, links, tables.
//
// Written here rather than pulled in because the input is an agent's output
// and the output is the app's own DOM: every node below is a React element
// built from text, so nothing an agent writes can become markup or script.

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  // code, bold, italic, link, bare URL: in that order of precedence.
  const re = /(`+)([^`]+?)\1|\*\*([^*]+?)\*\*|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]+[^\s<>)\].,;:!?])/g;
  let last = 0;
  let i = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${i++}`;
    if (m[2] !== undefined) out.push(<code key={k}>{m[2]}</code>);
    else if (m[3] !== undefined) out.push(<strong key={k}>{inline(m[3], k)}</strong>);
    else if (m[4] !== undefined) out.push(<em key={k}>{inline(m[4], k)}</em>);
    else {
      const href = m[6] ?? m[7]!;
      out.push(
        <a
          key={k}
          href={href}
          onClick={(e) => {
            e.preventDefault();
            void api.openExternal(href);
          }}
        >
          {m[5] ?? href}
        </a>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
}

function blocks(src: string): ReactNode[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let n = 0;
  const key = (): string => `b${n++}`;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = line.match(/^\s*(```+|~~~+)/);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      i += 1;
      out.push(
        <pre key={key()}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const k = key();
      out.push(<h3 key={k}>{inline(heading[2]!, k)}</h3>);
      i += 1;
      continue;
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      out.push(<hr key={key()} />);
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push(<blockquote key={key()}>{blocks(body.join("\n"))}</blockquote>);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]!)) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(cells(lines[i++]!));
      const k = key();
      out.push(
        <table key={k}>
          <thead>
            <tr>
              {head.map((c, j) => (
                <th key={j}>{inline(c, `${k}h${j}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={ri}>
                {r.map((c, j) => (
                  <td key={j}>{inline(c, `${k}r${ri}c${j}`)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>,
      );
      continue;
    }

    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      const ordered = /\d/.test(item[2]!);
      const indent = item[1]!.length;
      const items: string[][] = [];
      while (i < lines.length) {
        const m = lines[i]!.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (m && m[1]!.length <= indent + 1) {
          items.push([m[3]!]);
          i += 1;
        } else if (lines[i]!.trim() && /^\s{2,}/.test(lines[i]!) && items.length) {
          // A continuation or a nested item: belongs to the item above.
          items[items.length - 1]!.push(lines[i]!.replace(/^\s{2,4}/, ""));
          i += 1;
        } else break;
      }
      const k = key();
      const Tag = ordered ? "ol" : "ul";
      out.push(
        <Tag key={k}>
          {items.map((body, j) => {
            const [first, ...rest] = body;
            return (
              <li key={j}>
                {inline(first!, `${k}i${j}`)}
                {rest.length ? blocks(rest.join("\n")) : null}
              </li>
            );
          })}
        </Tag>,
      );
      continue;
    }

    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^\s*(```|~~~|#{1,4}\s|>|([-*+]|\d+[.)])\s)/.test(lines[i]!)
    ) {
      para.push(lines[i++]!);
    }
    if (!para.length) para.push(lines[i++]!);
    const k = key();
    out.push(
      <p key={k}>
        {para.map((l, j) => (
          <Fragment key={j}>
            {j > 0 ? <br /> : null}
            {inline(l, `${k}l${j}`)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return out;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="md">{blocks(text)}</div>;
});
