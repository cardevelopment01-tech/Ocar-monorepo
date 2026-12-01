// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// Value: protects=a vehicle category the admin adds later (Luxury Van) can get its first rate card from the admin panel, can have it as the default for
// every city, and shows up on the page once it has one; fails_when=the create dialog goes back to listing only categories that already have a card, the
// "All cities" choice stops sending a null city, or the page goes back to a fixed list of six slugs; why_new=none of that was possible for a new category
// (the Luxury Van could not be priced); seam=the API layer is mocked; no_claim=the server's own checks or the layout.

const api = vi.hoisted(() => ({
  rateCards: vi.fn(), surges: vi.fn(), history: vi.fn(), createRateCard: vi.fn(), cities: vi.fn(), categories: vi.fn(),
}))
vi.mock('@/lib/pricing-api', () => ({
  pricingApi: { getRateCards: api.rateCards, getSurgeEvents: api.surges, getRateCardHistory: api.history, createRateCard: api.createRateCard },
  rentalPackageApi: { list: vi.fn().mockResolvedValue([]) },
}))
vi.mock('@/lib/city-api', () => ({ cityApi: { list: api.cities } }))
vi.mock('@/lib/vehicle-api', () => ({ vehicleCategoryApi: { list: api.categories } }))
vi.mock('framer-motion', async () => (await import('@/components/offers/__tests__/framer-stub')).framerStub())

import RateCardsPage from '../page'

const card = (id: number, category_id: number, slug: string, name: string) => ({
  id, category_id, category_name: name, category_slug: slug, ride_type: 'one_way', trip_mode: 'standard', city_id: null, city_name: null,
  rate_per_km: '12.00', rate_per_min: '1.00', min_fare: '150.00', return_rate_per_km: null, hour_rate: null, km_per_day: null, driver_allowance_per_day: null,
  stop_charge: '0', base_fare: '0', pickup_free_wait_min: 3, pickup_wait_per_min: '3.00', effective_from: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z',
})
const category = (id: number, slug: string, display_name: string, is_active = true) => ({ id: String(id), slug, display_name, max_passengers: 4, luggage_capacity: 2, is_active, created_at: '2026-01-01T00:00:00Z', driver_count: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  api.rateCards.mockResolvedValue([card(1, 2, 'sedan', 'Sedan')])
  api.surges.mockResolvedValue([])
  api.history.mockResolvedValue([])
  api.cities.mockResolvedValue([{ id: 1, name: 'Bhubaneswar', status: 'active' }])
  api.categories.mockResolvedValue([category(2, 'sedan', 'Sedan'), category(8, 'luxury_van', 'Luxury Van'), category(9, 'retired', 'Retired Bus', false)])
  api.createRateCard.mockResolvedValue({})
})

describe('pricing for a category added after the first six', () => {
  it('shows the rate cards of a category outside the original list', async () => {
    api.rateCards.mockResolvedValue([card(1, 2, 'sedan', 'Sedan'), card(2, 8, 'luxury_van', 'Luxury Van')])
    render(<RateCardsPage />)
    expect(await screen.findByRole('heading', { name: 'Sedan' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Luxury Van' })).toBeInTheDocument()
  })

  it('offers every active category when adding a rate card, including one with no pricing yet, but not an inactive one', async () => {
    const user = userEvent.setup()
    render(<RateCardsPage />)
    await user.click(await screen.findByRole('button', { name: /Add Rate Card/ }))
    const dialog = await screen.findByRole('dialog')
    const [, categorySelect] = within(dialog).getAllByRole('combobox')
    const names = within(categorySelect!).getAllByRole('option').map((o) => o.textContent)
    expect(names).toContain('Luxury Van')
    expect(names).not.toContain('Retired Bus')
  })

  it('creates the default rate for all cities (a null city) for the new category', async () => {
    const user = userEvent.setup()
    render(<RateCardsPage />)
    await user.click(await screen.findByRole('button', { name: /Add Rate Card/ }))
    const dialog = await screen.findByRole('dialog')
    const [citySelect, categorySelect] = within(dialog).getAllByRole('combobox')
    await user.selectOptions(citySelect!, 'all')
    await user.selectOptions(categorySelect!, '8')
    const [perKm, perMin, minFare] = within(dialog).getAllByRole('spinbutton')
    await user.type(perKm!, '25'); await user.type(perMin!, '2'); await user.type(minFare!, '600')
    await user.type(within(dialog).getByRole('textbox'), 'First rate for the new category')
    await user.click(within(dialog).getByRole('button', { name: 'Create Rate Card' }))
    await waitFor(() => expect(api.createRateCard).toHaveBeenCalledTimes(1))
    expect(api.createRateCard).toHaveBeenCalledWith(expect.objectContaining({ category_id: 8, city_id: null, rate_per_km: 25, rate_per_min: 2, min_fare: 600 }))
  })

  it('still creates a rate for one city when a city is picked', async () => {
    const user = userEvent.setup()
    render(<RateCardsPage />)
    await user.click(await screen.findByRole('button', { name: /Add Rate Card/ }))
    const dialog = await screen.findByRole('dialog')
    const [citySelect, categorySelect] = within(dialog).getAllByRole('combobox')
    await user.selectOptions(citySelect!, '1')
    await user.selectOptions(categorySelect!, '8')
    const [perKm, perMin, minFare] = within(dialog).getAllByRole('spinbutton')
    await user.type(perKm!, '25'); await user.type(perMin!, '2'); await user.type(minFare!, '600')
    await user.type(within(dialog).getByRole('textbox'), 'First rate for the new category')
    await user.click(within(dialog).getByRole('button', { name: 'Create Rate Card' }))
    await waitFor(() => expect(api.createRateCard).toHaveBeenCalledWith(expect.objectContaining({ category_id: 8, city_id: 1 })))
  })

  it('the page still works when the category list cannot be loaded (the dialog falls back to categories with pricing)', async () => {
    api.categories.mockRejectedValue(new Error('down'))
    const user = userEvent.setup()
    render(<RateCardsPage />)
    await user.click(await screen.findByRole('button', { name: /Add Rate Card/ }))
    const dialog = await screen.findByRole('dialog')
    const [, categorySelect] = within(dialog).getAllByRole('combobox')
    expect(within(categorySelect!).getAllByRole('option').map((o) => o.textContent)).toContain('Sedan')
  })
})

describe('when the category list cannot be loaded', () => {
  it('says so, so a missing new category is not mistaken for a broken feature', async () => {
    api.categories.mockRejectedValue(new Error('down'))
    render(<RateCardsPage />)
    expect(await screen.findByRole('status')).toHaveTextContent(/full category list could not be loaded/)
  })
  it('shows no warning when it loads', async () => {
    render(<RateCardsPage />)
    await screen.findByRole('heading', { name: 'Sedan' })
    expect(screen.queryByText(/full category list could not be loaded/)).not.toBeInTheDocument()
  })
})
