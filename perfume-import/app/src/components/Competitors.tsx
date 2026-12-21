import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../lib/api'
import { ago } from '../lib/labels'
import { Failure, Loading } from './States'
import { Button } from './ui/button'

// „Конкуренти“ in Магазини (decisions #54): the competitors' shops per market. Only Shopify shops for now (their
// public catalog is read directly, free); comparison sites and other shops come in step 2.

export function Competitors() {
  const client = useQueryClient()
  const list = useQuery({ queryKey: ['competitors'], queryFn: api.competitors })
  const [domain, setDomain] = useState('')
  const [country, setCountry] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<number | null>(null)
  if (list.isPending) return <Loading what="конкурентите" />
  if (list.isError) return <Failure error={list.error} />
  const { competitors, countries } = list.data
  const chosen = country
  const add = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.addCompetitor(domain, chosen)
      setDomain('')
      setCountry('')
      void client.invalidateQueries({ queryKey: ['competitors'] })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const remove = async (id: number) => {
    setRemoving(null)
    try {
      await api.removeCompetitor(id)
      void client.invalidateQueries({ queryKey: ['competitors'] })
      void client.invalidateQueries({ queryKey: ['catalog'] })
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <section className="flex flex-col gap-2" aria-label="Конкуренти">
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 className="m-0 text-base font-semibold">Конкуренти</h2>
        <span className="text-sm text-ink-2">
          Магазини на Shopify по пазари. Цените им се четат само когато натиснеш „Провери пазара“ в „Продукти“.
        </span>
      </div>
      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full min-w-[720px] border-collapse text-sm">
          <thead>
            <tr className="bg-surface text-left text-xs text-ink-2">
              <th className="px-4 py-2 font-medium">Магазин</th>
              <th className="px-4 py-2 font-medium">Пазар</th>
              <th className="px-4 py-2 font-medium">Валута</th>
              <th className="px-4 py-2 font-medium">Последно прочетен</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            {competitors.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-3 text-ink-2">
                  Още няма конкуренти. Добави първия отдолу, напр. dekant.hr за HR.
                </td>
              </tr>
            )}
            {competitors.map((c) => (
              <tr key={c.id} className="border-t border-line-2">
                <td className="px-4 py-2">
                  <span className="font-medium">{c.label}</span>
                  {c.label !== c.domain && <span className="block text-xs text-ink-2">{c.domain}</span>}
                </td>
                <td className="px-4 py-2">{c.country}</td>
                <td className="px-4 py-2">{c.currency ?? '—'}</td>
                <td className="px-4 py-2">
                  {c.error ? (
                    <span className="text-blocked-text">{c.error}</span>
                  ) : c.read_at ? (
                    `${ago(c.read_at)} · ${c.products ?? 0} продукта`
                  ) : (
                    <span className="text-ink-2">още не</span>
                  )}
                </td>
                <td className="px-4 py-2 text-right">
                  {removing === c.id ? (
                    <span className="flex justify-end gap-2">
                      <Button size="sm" variant="primary" onClick={() => void remove(c.id)}>
                        Махни
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setRemoving(null)}>
                        Откажи
                      </Button>
                    </span>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => setRemoving(c.id)}>
                      Махни
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form onSubmit={(e) => void add(e)} className="flex flex-wrap items-end gap-3 border-t border-line bg-surface px-4 py-3">
          <label className="flex min-w-[220px] grow flex-col gap-1 text-xs text-ink-2">
            Адрес на магазина
            <input
              id="competitor-domain"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="dekant.hr"
              className="h-10 rounded-md border border-line bg-canvas px-3 text-base text-ink outline-none focus:border-accent"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-2">
            Пазар
            <select
              id="competitor-country"
              value={chosen}
              onChange={(e) => setCountry(e.target.value)}
              className="h-10 rounded-md border border-line bg-canvas px-3 text-base text-ink"
            >
              <option value="">Избери</option>
              {countries.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <Button type="submit" variant="primary" disabled={busy || !domain.trim() || !chosen}>
            {busy ? 'Проверявам магазина…' : 'Добави конкурент'}
          </Button>
        </form>
      </div>
      {error && <span className="text-sm text-blocked-text">{error}</span>}
    </section>
  )
}
