import React, { act } from 'react'
import { expect, it } from 'vitest'
import { CORDISX_PAGE_SCHEMA_V4, CORDISX_ROUTE_SCHEMA_V2 } from '../packages/cli/src/contracts.js'
import { NavigationRegistry, OutletRegistry, PageRegistry } from '../packages/cli/src/renderer/navigation.js'
import { installSharedReactRuntime } from '../packages/cli/src/renderer/react-runtime.js'
import { HostContextStore } from '../packages/cli/src/renderer/validation.js'
import { TestCodexRouteHistory } from './helpers/codex-route-history.js'
import { reactManagerFixture } from './helpers/react-manager.js'
import { fakeI18n, FakeOutlet } from './suites/navigation.fixtures.js'

it.each([true, false])(
  'retains only opted-in React routes (opt in = %s) and retires them with the seat',
  async retained => {
    const fixture = reactManagerFixture()
    const shared = installSharedReactRuntime(fixture.document)
    const pages = new PageRegistry()
    const outlets = new OutletRegistry()
    const i18n = fakeI18n()
    const seatFor = i18n.seatFor.bind(i18n)
    Object.assign(i18n, {
      subscribeInternal: () => () => {},
      seatFor: (...args: Parameters<typeof seatFor>) => {
        const seat = seatFor(...args)
        const snap = seat.getSnapshot()
        return { ...seat, getSnapshot: () => snap }
      },
    })
    const navigation = new NavigationRegistry(pages, outlets, i18n, new TestCodexRouteHistory(), new HostContextStore())
    const seat = fixture.document.createElement('main')
    fixture.document.body.append(seat)
    const title = { key: 'title', fallback: 'Test page' }
    try {
      outlets.declare(
        {
          schemaVersion: 1,
          id: 'manager.content',
          authority: 'host-adapter',
          scope: 'manager',
          preferredPlacement: 'absolute',
          contextPolicy: 'semantic',
          presentationGroup: 'manager',
        },
        new FakeOutlet(seat),
        path => path.startsWith('/manager/extensions/'),
      )
      pages.register(
        'demo',
        { $schema: CORDISX_PAGE_SCHEMA_V4, schemaVersion: 4, id: 'page', title, description: title, icon: 'host:info' },
        shared.defineReactPage(
          props => <section data-test-page>{props.routeDefinitionId}:{props.params.id ?? 'list'}</section>,
          retained ? { routeUpdates: 'same-page/v1' } : undefined,
        ),
      )
      for (
        const [id, path] of [['list', '/manager/extensions/demo'], ['detail', '/manager/extensions/demo/:id']] as const
      ) {
        navigation.register('demo', {
          $schema: CORDISX_ROUTE_SCHEMA_V2,
          schemaVersion: 2,
          id,
          path,
          outlet: 'manager.content',
          page: 'page',
          title,
          description: title,
        })
      }
      await act(async () => {
        await navigation.mountManagerContent('demo', { id: 'list' }, 'demo:nav', seat)
      })
      const original = seat.querySelector('[data-test-page]')!
      expect(original.textContent).toBe('list:list')
      for (const id of ['one', 'two']) {
        await act(async () => {
          await navigation.mountManagerContent('demo', { id: 'detail', params: { id } }, 'demo:nav', seat)
        })
        const current = seat.querySelector('[data-test-page]')!
        expect(current.textContent).toBe('detail:' + id)
        expect(current === original).toBe(retained)
      }
      const previous = seat.querySelector('[data-test-page]')
      await expect(
        navigation.mountManagerContent(
          'demo',
          { id: 'detail', params: { id: 'untrusted' } },
          'demo:nav',
          seat,
          undefined,
          undefined,
          undefined,
          'other-source',
        ),
      ).rejects.toThrow()
      expect(seat.querySelector('[data-test-page]')?.textContent).toBe('detail:two')
      await act(async () => {
        await navigation.mountManagerContent('demo', { id: 'detail', params: { id: 'new-seat' } }, 'demo:other', seat)
      })
      expect(seat.querySelector('[data-test-page]')).not.toBe(previous)
      await act(async () => {
        await navigation.closeManagerContent()
      })
      expect(seat.querySelector('[data-test-page]')).toBeNull()
    } finally {
      await act(async () => {
        await navigation.dispose()
      })
      shared.dispose()
      await fixture.dispose()
    }
  },
)
