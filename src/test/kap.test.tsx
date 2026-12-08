import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import * as client from '../api/client';
import type { ChatResponse } from '../api/types';
import { agentLabel } from '../components/KapTrace';
import { SLOW_AFTER_MS } from '../components/Turn';
import { renderApp } from './render';

/**
 * Answers from the KAP platform (the service's ASKAI_ENGINE=kap). The facts and
 * citations below are the shapes the service builds from a KAP run's tool
 * results (app/providers/kap_facts.py), so they must render like the code
 * engine's own.
 */
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const values = ['-1.14995', '-0.26807', '0.13104', '0.63486', '0.08365', '0.06501', '0.66176', '0.73379', '1.14613', '1.10806', '1.38165', '1.95029'];

const kapTrend: ChatResponse = {
  answer: 'The inflation rate in 2025 started at -1.15% in January and increased to 1.95% by December.',
  facts_payload: {
    ok: true,
    facts: {
      indicator: 'Inflation Rate',
      unit: '%',
      series: months.map((m, i) => ({ period_label: `${m} 2025`, actual: values[i] ?? null })),
      n_points: 12,
      first_period: 'Jan 2025',
      first_value: '-1.14995',
      last_period: 'Dec 2025',
      last_value: '1.95029',
      highest_period: 'Dec 2025',
      highest_value: '1.95029',
      lowest_period: 'Jan 2025',
      lowest_value: '-1.14995',
    },
    citations: [
      {
        indicator: 'Inflation Rate',
        data_source: 'Haver Analytics',
        table: 'kap',
        record_id: 'r1:cms.e4293295fb4346b07ac508dec461c23d.m',
        period_label: 'Jan 2025 – Dec 2025',
        country: 'Qatar',
      },
    ],
    kap: {
      run_id: 'r1',
      workflow_id: 'askai_workflow',
      trace_url: 'http://localhost:17100/p/sceai/workflows/askai_workflow/runs/r1',
      answered_by: ['askai_composer_agent_'],
      agents: ['askai_data_agent', 'askai_composer_agent_'],
      verified: true,
    },
  },
  chart: null,
  verified: true,
};

async function ask(question: string) {
  const { user } = renderApp();
  await user.type(screen.getByLabelText('Your question'), question);
  await user.click(screen.getByRole('button', { name: 'Ask' }));
  return user;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('a KAP answer', () => {
  it('renders its facts panel like the code engine’s', async () => {
    vi.spyOn(client, 'chatStream').mockResolvedValue(kapTrend);
    await ask('Show me the inflation trend over 2025');
    const card = await screen.findByRole('article');

    // Named above the answer (and again in Sources, in the Explore lens).
    expect(within(card).getAllByText('Inflation Rate').length).toBeGreaterThan(0);
    expect(within(card).getByText('Published points')).toBeInTheDocument();
    expect(within(card).getByText('Jan 2025')).toBeInTheDocument();
  });

  it('hides the KAP trace unless the build asks for it', async () => {
    vi.spyOn(client, 'chatStream').mockResolvedValue(kapTrend);
    await ask('Show me the inflation trend over 2025');
    await screen.findByRole('article');

    expect(screen.queryByTestId('kap-trace')).toBeNull();
  });

  it('shows the agents and links to the run when VITE_SHOW_KAP_TRACE is true', async () => {
    vi.stubEnv('VITE_SHOW_KAP_TRACE', 'true');
    vi.spyOn(client, 'chatStream').mockResolvedValue(kapTrend);
    await ask('Show me the inflation trend over 2025');
    const trace = await screen.findByTestId('kap-trace');

    expect(within(trace).getByText('data')).toBeInTheDocument();
    expect(within(trace).getByText('composer')).toBeInTheDocument();
    expect(within(trace).getByText('Figures checked')).toBeInTheDocument();
    expect(within(trace).getByRole('link', { name: /Open the run in KAP/ })).toHaveAttribute(
      'href',
      'http://localhost:17100/p/sceai/workflows/askai_workflow/runs/r1',
    );
  });

  it('shows nothing for a code-engine answer, even with the trace on', async () => {
    vi.stubEnv('VITE_SHOW_KAP_TRACE', 'true');
    const { kap: _kap, ...payload } = kapTrend.facts_payload;
    vi.spyOn(client, 'chatStream').mockResolvedValue({ ...kapTrend, facts_payload: payload });
    await ask('Show me the inflation trend over 2025');
    await screen.findByRole('article');

    expect(screen.queryByTestId('kap-trace')).toBeNull();
  });
});

describe('a long wait', () => {
  it('says the wait is expected once it passes SLOW_AFTER_MS', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(client, 'chatStream').mockImplementation(() => new Promise<ChatResponse>(() => {}));
    await ask('Show me the inflation trend over 2025');

    expect(screen.queryByText(/can take up to two minutes/)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(SLOW_AFTER_MS + 100);
    });
    // Once as the caption, once in the screen-reader status.
    expect(screen.getAllByText(/can take up to two minutes/).length).toBeGreaterThan(0);
  });

  it('allows more time than a KAP trend takes', () => {
    // The service waits for KAP up to 300s; the client must not give up first.
    expect(client.TIMEOUT_MS).toBeGreaterThan(300_000);
    expect(client.ASK_TIMEOUT_MS).toBeGreaterThan(300_000);
  });
});

it('names agents without the project prefix', () => {
  expect(agentLabel('askai_data_agent')).toBe('data');
  expect(agentLabel('askai_composer_agent_')).toBe('composer');
  expect(agentLabel('askai_followup_agent')).toBe('followup');
});
