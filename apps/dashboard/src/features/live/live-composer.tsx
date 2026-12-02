import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  ArrowUp,
  AtSign,
  ChevronDown,
  FileText,
  Slash,
  Sparkles,
  Square,
  X
} from "lucide-react";
import type {
  LiveAttachment,
  LiveCapabilities,
  LiveSession,
  LiveTurn,
  LiveTurnOptions
} from "@orchestrat/protocol";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import type { ApiClient } from "@/lib/api/client";
import { cn } from "@/lib/cn";
import { AgentLogo } from "./agent-logo";

type Suggestion = {
  key: string;
  attachment: LiveAttachment;
  label: string;
  description?: string;
};

/** The "/" or "@" word the caret is in, if any. */
export function activeTrigger(text: string, caret: number) {
  const match = /(^|\s)([/@])([^\s/@]*)$/.exec(text.slice(0, caret));
  if (!match) return undefined;
  const trigger = match[2] as "/" | "@";
  // A slash command only makes sense as the first word.
  if (trigger === "/" && text.slice(0, caret - match[0].length).trim())
    return undefined;
  return {
    trigger,
    query: match[3]!.toLowerCase(),
    start: caret - match[3]!.length - 1
  };
}

/** Ranks names that start with the query first, then ones containing it. */
function rank<T>(items: T[], query: string, name: (item: T) => string) {
  if (!query) return items;
  const starts: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const value = name(item).toLowerCase();
    const base = value.split("/").at(-1) ?? value;
    if (value.startsWith(query) || base.startsWith(query)) starts.push(item);
    else if (value.includes(query)) contains.push(item);
  }
  return [...starts, ...contains];
}

function suggestionsFor(
  capabilities: LiveCapabilities,
  trigger: "/" | "@",
  query: string
): Suggestion[] {
  if (trigger === "/")
    return rank(
      capabilities.commands.filter((command) => command.kind !== "agent"),
      query,
      (command) => command.name
    )
      .slice(0, 8)
      .map((command) => ({
        key: `${command.kind}:${command.name}`,
        attachment: {
          type: command.kind,
          name: command.name,
          ...(command.path ? { path: command.path } : {})
        },
        label: `/${command.name}`,
        description: command.description || undefined
      }));
  const agents = rank(
    capabilities.commands.filter((command) => command.kind === "agent"),
    query,
    (command) => command.name
  ).map((command) => ({
    key: `agent:${command.name}`,
    attachment: { type: "agent" as const, name: command.name },
    label: `@${command.name}`,
    description: command.description || "Subagent"
  }));
  const files = rank(capabilities.files, query, (file) => file).map((file) => ({
    key: `file:${file}`,
    attachment: { type: "file" as const, name: file },
    label: file
  }));
  return [...agents.slice(0, 3), ...files].slice(0, 8);
}

const chipLabel = (attachment: LiveAttachment) =>
  attachment.type === "file"
    ? attachment.name
    : attachment.type === "agent"
      ? `@${attachment.name}`
      : `/${attachment.name}`;

function SettingsMenu({
  session,
  capabilities,
  value,
  onChange
}: {
  session: LiveSession;
  capabilities: LiveCapabilities;
  value: (key: "model" | "effort" | "speed") => string | null;
  onChange: (key: "model" | "effort" | "speed", value: string) => void;
}) {
  const sections = (
    [
      ["model", "Model", capabilities.models],
      ["effort", "Effort", capabilities.efforts],
      ["speed", "Speed", capabilities.speeds]
    ] as const
  ).filter(([, , choices]) => choices.length);
  if (!sections.length) return null;
  const label = (key: "model" | "effort" | "speed") => {
    const id = value(key);
    const choices =
      key === "model"
        ? capabilities.models
        : key === "effort"
          ? capabilities.efforts
          : capabilities.speeds;
    return choices.find((choice) => choice.id === id)?.label ?? id;
  };
  const model = label("model");
  const extras = [
    capabilities.efforts.length ? label("effort") : null,
    capabilities.speeds.length && value("speed") !== "default"
      ? label("speed")
      : null
  ].filter(Boolean);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Model: ${model ?? "default"}`}
          className="h-8 max-w-64 gap-1.5 rounded-lg px-2 font-normal text-muted-foreground hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
        >
          <AgentLogo harness={session.harness} className="size-4" />
          <span className="truncate">{model ?? "Model"}</span>
          {extras.length ? (
            <span className="truncate text-muted-foreground/70">
              {extras.join(" · ")}
            </span>
          ) : null}
          <ChevronDown className="size-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        className="max-h-[min(32rem,var(--radix-dropdown-menu-content-available-height))] w-72"
      >
        {sections.map(([key, title, choices], index) => (
          <div key={key}>
            {index ? <DropdownMenuSeparator /> : null}
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              {title}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={value(key) ?? ""}
              onValueChange={(next) => onChange(key, next)}
            >
              {choices.map((choice) => (
                <DropdownMenuRadioItem key={choice.id} value={choice.id}>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{choice.label}</span>
                    {choice.description ? (
                      <span className="line-clamp-2 text-xs text-muted-foreground">
                        {choice.description}
                      </span>
                    ) : null}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Composer({
  api,
  projectId,
  session,
  runningTurn,
  onSent,
  errorText
}: {
  api: ApiClient;
  projectId: string;
  session: LiveSession;
  /** The turn the agent is working on, which the stop button interrupts. */
  runningTurn?: LiveTurn;
  onSent: () => unknown;
  errorText: (error: unknown) => string;
}) {
  const [prompt, setPrompt] = useState("");
  const [caret, setCaret] = useState(0);
  const [attachments, setAttachments] = useState<LiveAttachment[]>([]);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState<number | undefined>();
  const [picked, setPicked] = useState<
    Pick<LiveTurnOptions, "model" | "effort" | "speed">
  >({});
  const input = useRef<HTMLTextAreaElement>(null);
  // Where the caret goes after a menu pick, applied right after that render.
  const placeCaret = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const position = placeCaret.current;
    if (position === undefined) return;
    placeCaret.current = undefined;
    input.current?.focus();
    input.current?.setSelectionRange(position, position);
  });
  // In --tui mode the agent has its own screen; prompts go in as typed.
  const capabilities = session.mode === "tui" ? null : session.capabilities;

  // Grow with the text, up to the max height, like a chat box.
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [prompt]);

  const trigger = capabilities ? activeTrigger(prompt, caret) : undefined;
  const suggestions = useMemo(
    () =>
      trigger && capabilities && dismissed !== trigger.start
        ? suggestionsFor(capabilities, trigger.trigger, trigger.query).filter(
            (item) =>
              !attachments.some(
                (attachment) =>
                  attachment.type === item.attachment.type &&
                  attachment.name === item.attachment.name
              )
          )
        : [],
    [
      trigger?.trigger,
      trigger?.query,
      trigger?.start,
      capabilities,
      dismissed,
      attachments
    ]
  );
  const menuOpen = suggestions.length > 0;
  useEffect(() => setHighlight(0), [trigger?.trigger, trigger?.query]);

  const send = useMutation({
    mutationFn: (input: { prompt: string; options?: LiveTurnOptions }) =>
      api.startLiveTurn(projectId, session.id, input.prompt, input.options),
    onSuccess: () => {
      setPrompt("");
      setAttachments([]);
      void onSent();
    }
  });

  const stop = useMutation({
    mutationFn: (turnId: string) =>
      api.interruptLiveTurn(projectId, session.id, turnId),
    onSettled: () => void onSent()
  });

  /** Types a / or @ so its menu opens. */
  const insertTrigger = (character: "/" | "@") => {
    const element = input.current;
    const at = element?.selectionStart ?? prompt.length;
    const before = prompt.slice(0, at);
    const lead =
      character === "/" ? "" : before && !/\s$/.test(before) ? " " : "";
    const next =
      character === "/"
        ? `/${prompt.replace(/^\//, "")}`
        : `${before}${lead}@${prompt.slice(at)}`;
    const position = character === "/" ? 1 : before.length + lead.length + 1;
    setPrompt(next);
    setCaret(position);
    setDismissed(undefined);
    placeCaret.current = position;
  };

  const options = (): LiveTurnOptions | undefined => {
    if (!capabilities) return undefined;
    const chosen: LiveTurnOptions = {};
    if (picked.model && picked.model !== capabilities.model)
      chosen.model = picked.model;
    if (picked.effort && picked.effort !== capabilities.effort)
      chosen.effort = picked.effort;
    if (picked.speed && picked.speed !== capabilities.speed)
      chosen.speed = picked.speed;
    if (attachments.length) chosen.attachments = attachments;
    return Object.keys(chosen).length ? chosen : undefined;
  };

  const submit = () => {
    const text = prompt.trim();
    if (!text && !attachments.length) return;
    if (send.isPending) return;
    const chosen = options();
    send.mutate({
      prompt: text || "Go ahead.",
      ...(chosen ? { options: chosen } : {})
    });
  };

  const pick = (item: Suggestion) => {
    if (!trigger) return;
    const before = prompt.slice(0, trigger.start);
    const after = prompt.slice(caret).replace(/^\s+/, "");
    const next = `${before}${after}`;
    setPrompt(next);
    setAttachments((current) => [...current, item.attachment]);
    const position = before.length;
    setCaret(position);
    placeCaret.current = position;
  };

  const hint =
    session.mode === "tui"
      ? "The agent runs in its own terminal, so your message is delivered when it finishes its current turn."
      : session.status === "running" || session.queued_turns > 0
        ? "The agent is busy. Your message runs after the turns ahead of it."
        : session.status === "offline"
          ? "The terminal isn’t responding. Your message waits until it reconnects."
          : undefined;
  const canSend =
    (Boolean(prompt.trim()) || attachments.length > 0) && !send.isPending;
  const value = (key: "model" | "effort" | "speed") =>
    picked[key] ?? capabilities?.[key] ?? null;

  return (
    <form
      className="sticky bottom-0 z-10 -mx-1 bg-gradient-to-t from-background from-70% to-transparent px-1 pt-6 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="relative rounded-[1.25rem] border border-border/80 bg-card shadow-[0_0.25rem_1.25rem_rgb(0_0_0/0.06)] transition-[border-color,box-shadow] focus-within:border-foreground/20 focus-within:shadow-[0_0.25rem_1.5rem_rgb(0_0_0/0.09)]">
        {menuOpen ? (
          <ul
            role="listbox"
            id="live-suggestions"
            aria-label={trigger?.trigger === "/" ? "Commands" : "Mentions"}
            className="absolute inset-x-2 bottom-full mb-2 max-h-72 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg"
          >
            {suggestions.map((item, index) => (
              <li
                key={item.key}
                id={`live-suggestion-${index}`}
                role="option"
                aria-selected={index === highlight}
                className={cn(
                  "flex cursor-pointer items-start gap-2 rounded-lg px-2.5 py-1.5 text-sm",
                  index === highlight && "bg-accent text-accent-foreground"
                )}
                onMouseEnter={() => setHighlight(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(item);
                }}
              >
                {item.attachment.type === "file" ? (
                  <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                ) : item.attachment.type === "agent" ? (
                  <Sparkles className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <Slash className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-mono text-xs leading-5">
                    {item.label}
                  </span>
                  {item.description ? (
                    <span className="line-clamp-1 text-xs text-muted-foreground">
                      {item.description}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {attachments.length ? (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {attachments.map((attachment) => (
              <span
                key={`${attachment.type}:${attachment.name}`}
                className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted px-1.5 py-0.5 font-mono text-xs"
              >
                <span className="truncate">{chipLabel(attachment)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${chipLabel(attachment)}`}
                  className="rounded-sm text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    setAttachments((current) =>
                      current.filter((item) => item !== attachment)
                    )
                  }
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <Label htmlFor="live-prompt" className="sr-only">
          Message {session.agent_name}
        </Label>
        <textarea
          id="live-prompt"
          data-slot="live-composer-input"
          ref={input}
          value={prompt}
          maxLength={32_000}
          rows={1}
          role="combobox"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? "live-suggestions" : undefined}
          aria-activedescendant={
            menuOpen ? `live-suggestion-${highlight}` : undefined
          }
          aria-autocomplete="list"
          placeholder={`Reply to ${session.agent_name}…`}
          className="block max-h-60 min-h-12 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-sm leading-6 outline-none placeholder:text-muted-foreground"
          onChange={(event) => {
            setPrompt(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
          }}
          onSelect={(event) =>
            setCaret(event.currentTarget.selectionStart ?? prompt.length)
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (menuOpen) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setHighlight(
                  (current) =>
                    (current + step + suggestions.length) % suggestions.length
                );
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                pick(suggestions[highlight] ?? suggestions[0]!);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setDismissed(trigger?.start);
                return;
              }
            }
            if (event.key === "Backspace" && !prompt && attachments.length) {
              setAttachments((current) => current.slice(0, -1));
              return;
            }
            // Enter sends; Shift+Enter adds a line.
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="flex items-center gap-1 px-2.5 pb-2.5">
          {capabilities ? (
            <>
              {capabilities.commands.some((item) => item.kind !== "agent") ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Commands and skills"
                  className="rounded-lg text-muted-foreground"
                  onClick={() => insertTrigger("/")}
                >
                  <Slash />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Mention a file"
                className="rounded-lg text-muted-foreground"
                onClick={() => insertTrigger("@")}
              >
                <AtSign />
              </Button>
            </>
          ) : null}
          <div className="flex-1" />
          {capabilities ? (
            <SettingsMenu
              session={session}
              capabilities={capabilities}
              value={value}
              onChange={(key, next) =>
                setPicked((current) => ({ ...current, [key]: next }))
              }
            />
          ) : null}
          {runningTurn && !canSend ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Stop"
              disabled={runningTurn.interrupt_requested || stop.isPending}
              onClick={() => stop.mutate(runningTurn.id)}
              className="size-8 shrink-0 rounded-full text-foreground hover:bg-transparent hover:text-primary"
            >
              <Square className="size-4 fill-current" />
            </Button>
          ) : (
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              aria-label="Send"
              disabled={!canSend}
              className="size-8 shrink-0 rounded-full text-foreground hover:bg-transparent hover:text-primary disabled:text-muted-foreground/50"
            >
              <ArrowUp className="size-5" />
            </Button>
          )}
        </div>
      </div>
      {send.isError || hint ? (
        <p className="mt-1.5 truncate px-2 text-center text-xs text-muted-foreground">
          {send.isError ? (
            <span className="text-destructive">{errorText(send.error)}</span>
          ) : (
            hint
          )}
        </p>
      ) : null}
    </form>
  );
}
