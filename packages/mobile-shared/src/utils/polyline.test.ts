import { describe, expect, it } from 'vitest'
import { distanceToPolylineMetres, douglasPeucker, routeLengthM, simplifyPolyline, trimRoute, ROUTE_ON_ROUTE_M } from './polyline'

// 0.0001 deg lat is about 11 m
const line: [number, number][] = [[20.0, 85.0], [20.0, 85.01]]

describe('distanceToPolylineMetres', () => {
  it('is ~0 on the line and grows off it', () => {
    expect(distanceToPolylineMetres([20.0, 85.005], line)).toBeLessThan(1)
    const off = distanceToPolylineMetres([20.001, 85.005], line)
    expect(off).toBeGreaterThan(100)
    expect(off).toBeLessThan(120)
  })
  it('measures to the nearest end beyond the segment', () => {
    expect(distanceToPolylineMetres([20.0, 84.99], line)).toBeGreaterThan(1000)
  })
})

describe('douglasPeucker', () => {
  it('drops collinear points but keeps a real corner', () => {
    const pts: [number, number][] = [[0, 0], [0, 0.001], [0, 0.002], [0.002, 0.002]]
    const out = douglasPeucker(pts, 4)
    expect(out).toEqual([[0, 0], [0, 0.002], [0.002, 0.002]])
  })
})

describe('simplifyPolyline', () => {
  it('keeps endpoints and shrinks a dense straight line to two points', () => {
    const pts: [number, number][] = Array.from({ length: 200 }, (_, i) => [20, 85 + i * 0.0001])
    const out = simplifyPolyline(pts)
    expect(out[0]).toEqual(pts[0])
    expect(out.at(-1)).toEqual(pts.at(-1))
    expect(out.length).toBe(2)
  })
})

describe('trimRoute / routeLengthM', () => {
  const road: [number, number][] = [0, 1, 2, 3, 4, 5].map((i) => [20 + i * 0.001, 85])

  it('starts the line at the vehicle and drops what was driven', () => {
    const r = trimRoute(road, [20.0025, 85])
    expect(r.segIdx).toBe(2)
    expect(r.points[0]).toEqual([20.0025, 85])
    expect(r.points.slice(1)).toEqual(road.slice(3))
  })

  it('never moves backwards on a jittery fix', () => {
    expect(trimRoute(road, [20.0005, 85], 3).segIdx).toBeGreaterThanOrEqual(3)
  })

  it('reports distance off the road and does not join a far-off vehicle to it', () => {
    const r = trimRoute(road, [20.0025, 85.01])
    expect(r.offRouteM).toBeGreaterThan(ROUTE_ON_ROUTE_M)
    expect(r.points[0]).not.toEqual([20.0025, 85.01])
  })

  it('leaves a too-short line alone', () => {
    expect(trimRoute([[1, 1]], [1, 1]).points).toEqual([[1, 1]])
  })

  it('measures what is left: the trimmed length shrinks as the vehicle advances', () => {
    const full = routeLengthM(road)
    const left = routeLengthM(trimRoute(road, [20.0025, 85]).points)
    expect(full).toBeGreaterThan(540)
    expect(left).toBeGreaterThan(270)
    expect(left).toBeLessThan(290)
  })
})
