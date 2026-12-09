import { describe, expect, it, vi, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import * as client from '../api/client';
import type { SourceAnswer } from '../api/types';
import { renderApp } from './render';

/** Each house answers on its own time, so wait until both have. */
async function bothPanels(): Promise<HTMLElement[]> {
  await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(2));
  return screen.getAllByRole('article');
}

/** The picker is a menu now: open it, then choose. */
async function pick(user: ReturnType<typeof renderApp>['user'], option: string | RegExp) {
  await user.click(screen.getByRole('button', { name: /Answered by/ }));
  await user.click(screen.getByRole('option', { name: option }));
}

async function askBoth(question: string, option: string | RegExp = /Combined/) {
  const { user } = renderApp();
  await pick(user, option);
  await user.type(screen.getByLabelText('Your question'), question);
  await user.click(screen.getByRole('button', { name: 'Ask' }));
  return user;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('asking two houses', () => {
  it('shows no Oxford panel when the workflow skipped Oxford (a greeting)', async () => {
    const scai: SourceAnswer = { source: 'scai', ok: true, answer: 'Hello! I am ASK AI.', error: null, message_id: 'm-scai', verified: false };
    const oxford: SourceAnswer = { source: 'oxford', ok: false, answer: '', error: 'Oxford Economics answers questions about the economy, not greetings.', skipped: true };
    const both = { source: 'combined' as const, message_id: 'm-scai', scai, oxford };
    vi.spyOn(client, 'askStream').mockResolvedValue(both);
    vi.spyOn(client, 'ask').mockResolvedValue(both);
    await askBoth('hello');
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(1));
    expect(screen.getByRole('article')).toHaveAttribute('data-source', 'scai');
    expect(screen.queryByText(/not greetings/)).toBeNull();
  });

  it('links both halves of a KAP run to the run when the trace is on', async () => {
    vi.stubEnv('VITE_SHOW_KAP_TRACE', 'true');
    const kap = { run_id: 'r9', workflow_id: 'askai_combined', trace_url: 'http://localhost:17100/p/sceai/workflows/askai_combined?run=r9', verified: true };
    const half = (source: string, answer: string, answered_by: string[]): SourceAnswer => ({
      source, ok: true, answer, error: null, message_id: `m-${source}`, verified: source === 'scai', facts_payload: { ok: true, facts: {}, citations: [], kap: { ...kap, answered_by } } as SourceAnswer['facts_payload'],
    });
    const both = { source: 'combined' as const, message_id: 'm-scai', scai: half('scai', 'SCEAI: 2.03%.', ['Composer_Agent']), oxford: half('oxford', 'Oxford: 2.4%.', ['Oxford_Economics_Connector']) };
    vi.spyOn(client, 'askStream').mockResolvedValue(both);
    vi.spyOn(client, 'ask').mockResolvedValue(both);
    await askBoth('What was GDP growth in 2024?');
    const panels = await bothPanels();
    for (const panel of panels) {
      expect(within(panel as HTMLElement).getByRole('link', { name: /Open the run in KAP/ })).toHaveAttribute('href', kap.trace_url);
    }
  });

  it('renders two panels and never merges them', async () => {
    await askBoth('What was GDP growth in 2024?');
    const panels = await bothPanels();

    expect(panels[0]).toHaveAttribute('data-source', 'scai');
    expect(panels[1]).toHaveAttribute('data-source', 'oxford');

    // The disagreement is the point: both figures stand.
    expect(within(panels[1] as HTMLElement).getAllByText(/2\.4/).length).toBeGreaterThan(0);
  });

  it('names each house on its own panel', async () => {
    await askBoth('What was GDP growth in 2024?');
    const panels = await bothPanels();

    expect(within(panels[0] as HTMLElement).getByText('SCEAI Indicators')).toBeInTheDocument();
    expect(within(panels[1] as HTMLElement).getByText('Oxford Economics')).toBeInTheDocument();
  });

  it('renders Oxford tables rather than pipe soup', async () => {
    await askBoth('What was GDP growth in 2024?');
    const panels = await bothPanels();

    const table = within(panels[1] as HTMLElement).getByRole('table');
    expect(within(table).getByRole('cell', { name: '2.4' })).toBeInTheDocument();
  });

  it('keeps the half that worked when the other fails', async () => {
    await askBoth('What was GDP growth in 1990?');
    const panels = await bothPanels();

    expect(panels[1]).toHaveAttribute('data-ok', 'false');
    expect(
      within(panels[1] as HTMLElement).getByText(/No series matching that request/),
    ).toBeInTheDocument();
    // The SCAI answer is untouched by its neighbour failing.
    expect(panels[0]).toHaveAttribute('data-ok', 'true');
  });

  it('rates SCAI and never Oxford', async () => {
    const spy = vi.spyOn(client, 'sendFeedback');
    const user = await askBoth('What was GDP growth in 2024?');
    const panels = await bothPanels();

    // Oxford's answer carries no rating control at all.
    expect(within(panels[1] as HTMLElement).queryByRole('radio')).toBeNull();

    await user.click(
      within(panels[0] as HTMLElement).getByRole('radio', { name: 'Rate 4 out of 5' }),
    );
    await within(panels[0] as HTMLElement).findByText(/your rating was recorded/i);

    // SCAI's own id, not an Oxford one.
    expect(spy.mock.calls[0]?.[0]?.message_id).not.toMatch(/^ox_/);
  });

  it('shows SCAI while Oxford is still answering', async () => {
    const scai: SourceAnswer = {
      source: 'scai',
      ok: true,
      answer: 'Real GDP grew 2.1% in 2024.',
      error: null,
      message_id: 'm1',
    };
    // Oxford never answers here: only SCAI's panel can have filled in.
    vi.spyOn(client, 'askStream').mockImplementation((_req, handlers) => {
      handlers?.onPanel?.(scai);
      return new Promise(() => {});
    });

    await askBoth('What was GDP growth in 2024?');

    const answered = await screen.findByRole('article');
    expect(answered).toHaveAttribute('data-source', 'scai');
    expect(within(answered).getByText(/2\.1%/)).toBeInTheDocument();
    expect(document.querySelector('[data-source="oxford"]')).toHaveAttribute(
      'data-pending',
      'true',
    );
  });
});

describe('sending a question outside', () => {
  it('starts on the premises, every session', async () => {
    const { user } = renderApp();

    // Never written to storage: an outside source is chosen again each time.
    expect(screen.getByRole('button', { name: /Answered by/ })).toHaveTextContent(
      'SCEAI Indicators',
    );

    await user.click(screen.getByRole('button', { name: /Answered by/ }));
    expect(screen.getAllByRole('option', { name: /SCEAI Indicators/ })[0]).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('stops offering Oxford when the deployment cannot reach it', async () => {
    vi.spyOn(client, 'askStream').mockRejectedValue(
      new client.SourceUnavailable('Oxford Economics is not configured on this deployment.'),
    );

    const user = await askBoth('What was GDP growth in 2024?');
    await screen.findByText(/not configured on this deployment/);

    // The options are withdrawn rather than left to fail again.
    await user.click(screen.getByRole('button', { name: /Answered by/ }));
    expect(screen.queryByRole('option', { name: /Oxford/ })).toBeNull();
    expect(screen.getAllByRole('option', { name: /SCEAI Indicators/ })[0]).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});
