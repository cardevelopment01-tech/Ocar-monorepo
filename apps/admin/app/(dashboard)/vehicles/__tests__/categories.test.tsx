// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'

// Value: protects=an admin who adds a vehicle category is told why a save failed (a duplicate slug used to fail silently and was retried five times), can
// save a large van with its real seats and luggage, and the form stops at the same limits the driver app's vehicle step accepts; fails_when=the dialog stops
// showing the server's reason, the form limits drift below the server's (60 seats, 50 bags), or the typed numbers are changed before saving;
// why_new=the dialog swallowed every error and capped luggage at 10; seam=the API layer is mocked; no_claim=real layout or the server's own checks.

const api = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), update: vi.fn(),
}))
vi.mock('@/lib/vehicle-api', () => ({
  vehicleCategoryApi: api,
  vehicleBrandApi: { list: vi.fn().mockResolvedValue([]) },
  vehicleModelApi: { list: vi.fn().mockResolvedValue([]) },
  fleetApi: {}, vehicleDocApi: {},
}))
vi.mock('@/lib/use-csv-export', () => ({
  useCsvExport: () => ({ status: 'idle', start: vi.fn() }), ExportStatus: () => null, ExportButton: () => null, OPS_ROLES: [], FINANCE_ROLES: [],
}))
vi.mock('@/lib/auth-context', () => ({ useAdminAuth: () => ({ admin: { role: 'ops_admin' } }) }))

import VehiclesPage from '../page'

const category = { id: '1', slug: 'sedan', display_name: 'Sedan', max_passengers: 4, luggage_capacity: 2, is_active: true, created_at: '2026-01-01T00:00:00Z', driver_count: 3 }
const refused = (status: number, data: Record<string, unknown>) => new AxiosError('failed', String(status), undefined, undefined, { status, data, statusText: '', headers: {}, config: {} as never })

beforeEach(() => {
  vi.clearAllMocks()
  api.list.mockResolvedValue([category])
})

async function openAddDialog() {
  const user = userEvent.setup()
  render(<VehiclesPage />)
  await screen.findByText('Sedan')
  await user.click(screen.getByRole('button', { name: /\+ Add Category/ }))
  return user
}

describe('Add category dialog', () => {
  it('shows why a save was refused, so a duplicate slug is not retried blindly', async () => {
    api.create.mockRejectedValue(refused(409, { error: 'Already exists', code: 'DUPLICATE_ENTRY' }))
    const user = await openAddDialog()
    await user.click(screen.getByRole('button', { name: 'Add Category' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Another category already uses this slug. Choose a different one.')
  })

  it('falls back to a plain line when the server sent no reason', async () => {
    api.create.mockRejectedValue(refused(404, {}))
    const user = await openAddDialog()
    await user.click(screen.getByRole('button', { name: 'Add Category' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not add the category.')
  })

  it('offers the same limits as the driver step: up to 60 seats and 50 bags', async () => {
    await openAddDialog()
    expect(screen.getByDisplayValue('4')).toHaveAttribute('max', '60')
    expect(screen.getByDisplayValue('2')).toHaveAttribute('max', '50')
  })

  it('saves a large van with its real seats and luggage, unchanged', async () => {
    api.create.mockResolvedValue({ ...category, id: '9', slug: 'luxury-van', display_name: 'Luxury Van', max_passengers: 17, luggage_capacity: 12 })
    const user = await openAddDialog()
    const [slug, name] = screen.getAllByRole('textbox')
    await user.type(slug!, 'luxury van')
    expect(slug).toHaveValue('luxury_van')
    await user.type(name!, 'Luxury Van')
    const [seats, bags] = screen.getAllByRole('spinbutton')
    await user.clear(seats!); await user.type(seats!, '17')
    await user.clear(bags!); await user.type(bags!, '12')
    await user.click(screen.getByRole('button', { name: 'Add Category' }))
    await waitFor(() => expect(api.create).toHaveBeenCalledWith({ slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 17, luggage_capacity: 12, is_active: true }))
    expect(await screen.findByText('Luxury Van')).toBeInTheDocument()
  })
})

describe('Edit category dialog: renaming a slug', () => {
  const luxuryVan = { ...category, id: '8', slug: 'luxury-van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12 }

  async function openEditDialog() {
    api.list.mockResolvedValue([luxuryVan])
    const user = userEvent.setup()
    render(<VehiclesPage />)
    await screen.findByText('Luxury Van')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    return user
  }

  it('lets the admin change luxury-van to luxury_van, sending only the slug that changed and keeping the real seats and bags', async () => {
    api.update.mockResolvedValue({ ...luxuryVan, slug: 'luxury_van' })
    const user = await openEditDialog()
    const [slug] = screen.getAllByRole('textbox')
    expect(slug).not.toHaveAttribute('readonly')
    await user.clear(slug!)
    await user.type(slug!, 'Luxury Van')
    expect(slug).toHaveValue('luxury_van')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('8', { slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12, is_active: true }))
    expect(await screen.findByText('luxury_van')).toBeInTheDocument()
  })

  it('does not send a slug when only another field changed', async () => {
    api.update.mockResolvedValue(luxuryVan)
    const user = await openEditDialog()
    const [, name] = screen.getAllByRole('textbox')
    await user.type(name!, ' XL')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1))
    expect(api.update.mock.calls[0]![1]).not.toHaveProperty('slug')
  })

  it('says another category already uses the slug, instead of a bare "Already exists"', async () => {
    api.update.mockRejectedValue(refused(409, { error: 'Already exists', code: 'DUPLICATE_ENTRY' }))
    const user = await openEditDialog()
    const [slug] = screen.getAllByRole('textbox')
    await user.clear(slug!)
    await user.type(slug!, 'van')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Another category already uses this slug')
  })

  it('warns that the rider app picks pictures by slug', async () => {
    await openEditDialog()
    expect(screen.getByText(/picks a vehicle picture by slug/)).toBeInTheDocument()
  })
})

describe('Edit category dialog: built-in categories and tidy slugs', () => {
  const autoRickshaw = { ...category, id: '7', slug: 'auto_rickshaw', display_name: 'Auto Rickshaw', max_passengers: 3, luggage_capacity: 2 }

  it('locks the slug of a built-in category, whose slug the pricing and dispatch rules read', async () => {
    api.list.mockResolvedValue([autoRickshaw])
    const user = userEvent.setup()
    render(<VehiclesPage />)
    await screen.findByText('Auto Rickshaw')
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const [slug] = screen.getAllByRole('textbox')
    expect(slug).toHaveAttribute('readonly')
    expect(screen.getByText('Slug (built-in, cannot change)')).toBeInTheDocument()
  })

  it('removes a stray trailing space or underscore on save, so Luxury Van is never saved as luxury_van_', async () => {
    api.create.mockResolvedValue({ ...category, id: '9', slug: 'luxury_van', display_name: 'Luxury Van' })
    const user = await openAddDialog()
    const [slug, name] = screen.getAllByRole('textbox')
    await user.type(slug!, 'luxury van ')
    expect(slug).toHaveValue('luxury_van_')
    await user.type(name!, 'Luxury Van')
    await user.click(screen.getByRole('button', { name: 'Add Category' }))
    await waitFor(() => expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ slug: 'luxury_van' })))
  })
})
