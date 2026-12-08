import { headers } from "next/headers";
import type { Branding } from "./marca";
import { MARCA_PADRAO } from "./marca";

/**
 * Resolve a marca do HOST no servidor (white label, §69) — roda no layout raiz,
 * antes da primeira pintura, para a tela de login já sair vestida sem piscar as
 * cores do Hub Capture.
 *
 * Fala com a API pela rede interna (mesmo `API_INTERNAL_URL` do proxy). API fora
 * do ar ou lenta NUNCA derruba a página: cai no Hub Capture.
 *
 * Cache PRÓPRIO, em memória, por host — não o data cache do Next
 * (`next.revalidate`). Aquele guarda a resposta em disco e, se a primeira
 * consulta de um host voltou "sem marca" (marca criada depois, API ocupada), a
 * revalidação em segundo plano não tinha como ser observada: a página seguia no
 * padrão mesmo com a marca editada. Aqui a regra é explícita: resposta boa vale
 * `TTL_MS`; falha NUNCA sobrescreve a última resposta boa (serve a anterior) e
 * é registrada no log do container — "a marca não aparece" vira uma linha de
 * `docker logs` em vez de um mistério.
 */

const TTL_MS = 30_000;
const TIMEOUT_MS = 4_000;
const LOG_INTERVALO_MS = 60_000;

type Entrada = { marca: Branding; em: number };
const cache = new Map<string, Entrada>();
// o layout pede a marca 3× por página (metadata, viewport, layout): uma
// consulta só por host em voo
const emVoo = new Map<string, Promise<Branding>>();
let ultimoLog = 0;

function registrarFalha(host: string, url: string, motivo: string): void {
  const agora = Date.now();
  if (agora - ultimoLog < LOG_INTERVALO_MS) return;
  ultimoLog = agora;
  console.error(`[marca] falha ao resolver a marca de ${host} em ${url}: ${motivo}`);
}

export async function marcaDoHost(): Promise<Branding> {
  const h = await headers();
  const host = (h.get("x-forwarded-host") ?? h.get("host") ?? "")
    .split(",")[0]!
    .trim()
    .toLowerCase();
  if (!host) return MARCA_PADRAO;

  const anterior = cache.get(host);
  if (anterior && Date.now() - anterior.em < TTL_MS) return anterior.marca;

  const pendente = emVoo.get(host);
  if (pendente) return pendente;
  const consulta = consultar(host, anterior).finally(() => emVoo.delete(host));
  emVoo.set(host, consulta);
  return consulta;
}

async function consultar(host: string, anterior: Entrada | undefined): Promise<Branding> {
  const api = process.env.API_INTERNAL_URL ?? "http://localhost:8000";
  const url = `${api}/api/v1/branding?host=${encodeURIComponent(host)}`;
  // AbortController com clearTimeout, NUNCA `AbortSignal.timeout`: o timer
  // deste seguia vivo depois da resposta lida e, ao disparar, abortava o
  // stream que o fetch do Next já tinha copiado — "controller[kState].
  // transformAlgorithm is not a function" no log e a página caindo no padrão.
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(url, { cache: "no-store", signal: controle.signal });
    if (!resp.ok) {
      registrarFalha(host, url, `HTTP ${resp.status}`);
      return anterior?.marca ?? MARCA_PADRAO;
    }
    const bruta = (await resp.json()) as Branding; // corpo lido ANTES do clearTimeout
    // cinto e suspensório: o CSS vai dentro de <style>; nada pode fechar a tag
    const marca = { ...bruta, css: (bruta.css ?? "").replace(/<\/(style)/gi, "<\\/$1") };
    cache.set(host, { marca, em: Date.now() });
    return marca;
  } catch (erro) {
    registrarFalha(host, url, erro instanceof Error ? erro.message : String(erro));
    return anterior?.marca ?? MARCA_PADRAO;
  } finally {
    clearTimeout(timer);
  }
}
