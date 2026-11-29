import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { AppInfo, Id, Theme, UpdateState } from "../../shared/types";
import { api } from "./bridge";
import { Home } from "./components/Home";
import { Org } from "./components/Org";
import { Session } from "./components/Session";
import { SettingsPage } from "./components/SettingsPage";
import { Sidebar } from "./components/Sidebar";
import { TaskDetail } from "./components/TaskDetail";
import { TeamForm } from "./components/TeamForm";
import { TeamView } from "./components/TeamView";
import { teamsOf, useData } from "./store";
import { cx, hashToView, viewToHash, type Side, type View } from "./util";

// The window: a sidebar, the page you are on, and at most one thing open
// beside it (a task, or an agent's session).

interface Nav {
  view: View;
  side: Side;
  go: (v: View) => void;
  openAgent: (id: Id) => void;
  openTask: (id: Id) => void;
  closeSide: () => void;
  info: AppInfo | null;
  update: UpdateState;
}

const NavContext = createContext<Nav | null>(null);

export function useNav(): Nav {
  const nav = useContext(NavContext);
  if (!nav) throw new Error("useNav outside the app");
  return nav;
}

function useTheme(theme: Theme): void {
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const set = (): void => {
      const forced = new URLSearchParams(location.search).get("theme");
      const t = forced === "light" || forced === "dark" ? forced : theme === "system" ? (media.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = t;
    };
    set();
    media.addEventListener("change", set);
    return () => media.removeEventListener("change", set);
  }, [theme]);
}

export function App() {
  const data = useData();
  const teams = useMemo(() => teamsOf(data), [data]);
  const [view, setView] = useState<View>(() => hashToView(location.hash) ?? { page: "home" });
  const [side, setSide] = useState<Side>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [update, setUpdate] = useState<UpdateState>({ state: "idle" });
  const [landed, setLanded] = useState(false);

  useTheme(data.settings.theme);

  useEffect(() => {
    void api.info().then(setInfo);
    void api.updateState().then(setUpdate);
    return api.onUpdate(setUpdate);
  }, []);

  // Refresh what is known about Claude Code when its path is changed.
  useEffect(() => {
    if (data.ready) void api.info().then(setInfo);
  }, [data.ready, data.settings.claudePath]);

  const go = useCallback((v: View) => {
    setView(v);
    setSide(null);
    history.replaceState(null, "", `#${viewToHash(v)}`);
  }, []);

  // The hash is the address: changing it by hand (or from a script) goes there.
  useEffect(() => {
    const onHash = (): void => {
      const v = hashToView(location.hash);
      if (v) {
        setView(v);
        setSide(null);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Where to land once the ledger has loaded: somewhere that exists.
  useEffect(() => {
    if (!data.ready || landed) return;
    setLanded(true);
    const asked = hashToView(location.hash);
    if (asked) {
      if ((asked.page === "team" || asked.page === "team-settings") && !data.teams.has(asked.teamId)) {
        const byName = teams.find((t) => t.key.toLowerCase() === asked.teamId.toLowerCase());
        if (byName) setView({ ...asked, teamId: byName.id });
        else setView(teams.length ? { page: "home" } : { page: "new-team" });
      }
      return;
    }
    if (!teams.length) setView({ page: "new-team" });
  }, [data.ready, landed, teams, data.teams]);

  // Development aid: ?open=task:API-12 or ?open=agent:Nova opens it beside the page.
  useEffect(() => {
    if (!data.ready) return;
    const want = new URLSearchParams(location.search).get("open");
    if (!want) return;
    const [kind, ref] = want.split(":");
    if (kind === "task") {
      const t = [...data.tasks.values()].find((x) => x.key === ref);
      if (t) setSide({ kind: "task", taskId: t.id });
    } else if (kind === "agent") {
      const a = [...data.agents.values()].find((x) => x.name === ref);
      if (a) setSide({ kind: "agent", agentId: a.id });
    }
    // Once, when the ledger arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.ready]);

  // A team that was archived while you were looking at it.
  useEffect(() => {
    if ((view.page === "team" || view.page === "team-settings") && data.ready && landed) {
      const t = data.teams.get(view.teamId);
      if (!t || t.archived) go(teams.length ? { page: "home" } : { page: "new-team" });
    }
  }, [view, data.ready, landed, data.teams, teams, go]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && side) {
        // Escape inside a terminal belongs to the agent (it interrupts a turn).
        if ((e.target as HTMLElement | null)?.closest(".xterm")) return;
        setSide(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [side]);

  const nav = useMemo<Nav>(
    () => ({
      view,
      side,
      go,
      openAgent: (id) => setSide((s) => (s?.kind === "agent" && s.agentId === id ? null : { kind: "agent", agentId: id })),
      openTask: (id) => setSide((s) => (s?.kind === "task" && s.taskId === id ? null : { kind: "task", taskId: id })),
      closeSide: () => setSide(null),
      info,
      update,
    }),
    [view, side, go, info, update],
  );

  const lights = info ? info.platform === "darwin" : false;

  let page: React.ReactNode = null;
  if (!data.ready) page = <div className="panel" />;
  else if (view.page === "home") page = <Home />;
  else if (view.page === "org") {
    page = (
      <div className="panel">
        <header className="head drag">
          <h1 className="head-title">Org chart</h1>
        </header>
        <Org />
      </div>
    );
  } else if (view.page === "team") page = <TeamView teamId={view.teamId} tab={view.tab} />;
  else if (view.page === "team-settings") page = <TeamForm key={view.teamId} teamId={view.teamId} />;
  else if (view.page === "new-team") page = <TeamForm key="new" />;
  else if (view.page === "settings") page = <SettingsPage />;

  return (
    <NavContext.Provider value={nav}>
      <div className={cx("app", !lights && "no-lights")}>
        <Sidebar />
        <div className={cx("stage", side && "with-side", side?.kind === "agent" && "wide-side")}>
          {page}
          {side?.kind === "agent" ? <Session key={side.agentId} agentId={side.agentId} /> : null}
          {side?.kind === "task" ? <TaskDetail key={side.taskId} taskId={side.taskId} /> : null}
        </div>
      </div>
    </NavContext.Provider>
  );
}
