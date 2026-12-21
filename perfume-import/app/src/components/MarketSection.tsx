import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { api, type MarketOurs } from '../lib/api'
import { cn } from '../lib/cn'
import { ago } from '../lib/labels'
import { Failure, Loading } from './States'
import { Button } from './ui/button'

// „Пазарът“ (decisions #54): our price beside the competitors' for the same product, per market. Nothing is read
// by itself: „Провери пазара“ asks each competitor of the product's markets for it now.

const MARGIN = 0.05

export function diffText(diff: number | null | undefined): { text: string; tone: string } | null {
  if (diff == null) return null
  const pct = Math.round(diff * 100)
  if (diff > MARGIN) return { text: `+${pct}% над пазара`, tone: 'bg-blocked-tint text-blocked-text' }
  if (diff < -MARGIN) return { text: `${pct}% под пазара`, tone: 'bg-warning-tint text-warning-text' }
  return { text: 'на нивото на пазара', tone: 'bg-surface text-ok' }
}

const money = (value: number | null | undefined, currency: string | null | undefined) =>
  value == null ? '—' : `${value.toLocaleString('bg-BG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency === 'EUR' || !currency ? '€' : currency}`

export function MarketSection({ productId }: { productId: number }) {
  const client = useQueryClient()
  const market = useQuery({ queryKey: ['market', productId], queryFn: () => api.productMarket(productId) })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (market.isPending) return <Loading what="пазара" />
  if (market.isError) return <Failure error={market.error} />
  const d = market.data
  const withRivals = d.markets.filter((b) => b.competitors)
  const check = async () => {
    setBusy(true)
    setError(null)
    try {
      const fresh = await api.checkProductMarket(productId)
      client.setQueryData(['market', productId], fresh)
      void client.invalidateQueries({ queryKey: ['catalog'] })
      if (fresh.errors?.length) setError(fresh.errors.join(' '))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="flex flex-col gap-2" aria-label="Пазарът">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="m-0 grow text-base font-semibold">Пазарът</h2>
        <Button size="sm" disabled={busy || !withRivals.length} onClick={() => void check()}>
          {busy ? 'Проверявам при конкурентите…' : 'Провери пазара за този продукт'}
        </Button>
      </div>
      {error && <span className="text-sm text-blocked-text">{error}</span>}
      {!withRivals.length ? (
        <span className="text-sm text-ink-2">
          Няма конкуренти за {d.markets.map((b) => b.country).join(', ') || 'пазарите'} на този продукт. Добави ги в{' '}
          <Link to="/stores">Магазини → Конкуренти</Link>.
        </span>
      ) : (
        withRivals.map((b) => (
          <div key={b.country} className="overflow-hidden rounded-lg border border-line">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-surface px-4 py-2.5 text-sm">
              <span className="font-semibold">{b.country}</span>
              {b.ours.map((o) => (
                <Ours key={o.store} o={o} />
              ))}
              <span className="grow" />
              <span className="text-xs text-ink-2">
                {b.checked_at ? `проверено ${ago(b.checked_at)}` : 'още не е проверено'}
              </span>
            </div>
            {b.checked_at && !b.offers.length ? (
              <div className="px-4 py-3 text-sm text-ink-2">Конкурентите в {b.country} нямат този продукт.</div>
            ) : (
              b.offers.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] border-collapse text-sm">
                    <thead>
                      <tr className="text-left text-xs text-ink-2">
                        <th className="px-4 py-2 font-medium">Конкурент</th>
                        <th className="px-4 py-2 font-medium">Продукт при тях</th>
                        <th className="px-4 py-2 text-right font-medium">Цена</th>
                        <th className="px-4 py-2 text-right font-medium">€ за ml</th>
                        <th className="px-4 py-2 font-medium">Наличност</th>
                        <th className="px-4 py-2 font-medium">Как е намерен</th>
                      </tr>
                    </thead>
                    <tbody>
                      {b.offers.map((o) => (
                        <tr key={o.url + o.title} className="border-t border-line-2">
                          <td className="px-4 py-2">{o.competitor}</td>
                          <td className="px-4 py-2">
                            <a href={o.url} target="_blank" rel="noreferrer" className="no-underline hover:underline">
                              {o.title}
                            </a>
                          </td>
                          <td className="tabular px-4 py-2 text-right">
                            {money(o.price, o.currency)}
                            {o.currency !== 'EUR' && <span className="block text-xs text-ink-2">{money(o.eur, 'EUR')}</span>}
                          </td>
                          <td className="tabular px-4 py-2 text-right">{o.per_ml?.toFixed(2) ?? '—'}</td>
                          <td className={cn('px-4 py-2', o.available ? 'text-ok' : 'text-blocked-text')}>
                            {o.available ? 'има' : 'изчерпан'}
                          </td>
                          <td className="px-4 py-2 text-ink-2">{o.how}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            )}
          </div>
        ))
      )}
      <span className="text-xs text-ink-2">
        Различните размери се сравняват по € за ml, декант с декант и цяла бутилка с цяла бутилка; тестер само с тестер.
      </span>
    </section>
  )
}

function Ours({ o }: { o: MarketOurs }) {
  const d = diffText(o.diff)
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="text-ink-2">{o.label}:</span>
      <span className="tabular font-medium">{money(o.price, o.currency)}</span>
      {o.market_eur != null && (
        <span className="tabular text-ink-2">
          · пазарът {money(o.market_eur, 'EUR')}
          {o.by === 'per_ml' ? ' (по € за ml)' : ''}
        </span>
      )}
      {d && <span className={cn('rounded-full px-2 py-0.5 text-xs', d.tone)}>{d.text}</span>}
    </span>
  )
}
