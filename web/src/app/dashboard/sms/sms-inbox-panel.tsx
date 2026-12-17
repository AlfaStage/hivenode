"use client";

import { useEffect, useState } from "react";
import { Inbox } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

type Entry = {
  id: string;
  messageId: string | null;
  kind: "REPLY" | "NETWORK_NOTICE";
  receivedAt: string;
  correspondent: string | null;
  preview: string | null;
  device: { label: string };
};
type Page = { events: Entry[]; nextCursor: string | null };

async function readPage(after?: string, signal?: AbortSignal) {
  const query = after ? "?after=" + encodeURIComponent(after) : "";
  const response = await fetch("/api/sms/pilot/inbox" + query, { cache: "no-store", signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Não foi possível carregar a caixa de SMS.");
  return result.data as Page;
}

export function SmsInboxPanel() {
  const [page, setPage] = useState<Page>();
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void readPage(undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result);
    }).catch(failure => {
      if (!controller.signal.aborted) setError((failure as Error).message);
    });
    return () => controller.abort();
  }, [generation]);

  async function more() {
    if (!page?.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError("");
    try {
      const next = await readPage(page.nextCursor);
      setPage({ events: [...page.events, ...next.events], nextCursor: next.nextCursor });
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setLoadingMore(false);
    }
  }

  return <Card className="min-w-0 [--card-spacing:--spacing(5)]">
    <CardHeader className="border-b border-border">
      <CardTitle className="flex items-center gap-2 text-lg">
        <Inbox className="size-4 text-amber-500" aria-hidden /> Respostas e avisos
      </CardTitle>
      <CardDescription>Autorize a leitura de SMS no app para receber respostas relacionadas aos envios e avisos do Android.</CardDescription>
    </CardHeader>
    <CardContent className="flex flex-col gap-3">
      <Button variant="ghost" size="sm" className="w-fit" disabled={loadingMore} onClick={() => {
        setError(""); setPage(undefined); setGeneration(current => current + 1);
      }}>Atualizar caixa de entrada</Button>
      {error && <p role="status" className="text-sm">{error}</p>}
      {!error && !page && <p role="status" className="text-sm text-muted-foreground">Carregando caixa de SMS…</p>}
      {page?.events.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma resposta ou aviso sincronizado.</p>}
      {!!page?.events.length && <ul className="divide-y divide-border rounded-lg border border-border">
        {page.events.map(event => <li key={event.id} className="space-y-2 px-3 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={event.kind === "REPLY" ? "secondary" : "outline"}>
              {event.kind === "REPLY" ? "Resposta" : "Aviso de falha"}
            </Badge>
            {event.correspondent && <span className="text-sm">{event.correspondent}</span>}
            <time className="text-xs text-muted-foreground" dateTime={event.receivedAt}>
              {new Date(event.receivedAt).toLocaleString("pt-BR")}
            </time>
          </div>
          {event.preview && <p className="whitespace-pre-wrap break-words text-sm">{event.preview}</p>}
          <p className="break-words text-xs text-muted-foreground">
            {event.device.label}{event.messageId ? " · Envio " + event.messageId : " · Sem envio identificado"}
          </p>
        </li>)}
      </ul>}
      {page?.nextCursor && <Button variant="outline" size="sm" className="w-fit" disabled={loadingMore}
        onClick={() => void more()}>Mais mensagens</Button>}
    </CardContent>
  </Card>;
}
