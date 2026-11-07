import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { designTarget } from '../scripts/lib/approval.ts';
import { artifactPath } from '../scripts/lib/artifacts.ts';
import { newItem, getItem } from '../scripts/lib/items.ts';
import { fixtureItem as setItem, fixtureStage as setItemStage } from './helpers.ts';
import { lockItem } from '../scripts/lib/lock.ts';
import { beginLiveInteraction, consumeDesignFeedback, observeDesignDriver, prepareLiveWait, publishDesignRequest,
  readDesignFeedback, recordDesignFeedback, stopLiveWatch, suspendLiveWatch } from '../scripts/lib/liveContinuation.ts';
import { invokeSignals } from '../scripts/lib/signals.ts';
import { newContext, runCli, feedbackResolutionFixture, designPublicationFixture, governingFixture, designDriverFixture } from './helpers.ts';

function pending() {
  newContext();
  newItem({ id: 42, org: 'contoso', project: 'Storage', kind: 'parent', type: 'User Story', title: 'Feedback' });
  setItem(42, { ado: { hldId: 43, hldOwned: true }, hld: { version: 1, approvalRequestedAt: '2026-10-23T17:00:00Z' } });
  setItemStage(42, 'awaiting-approval'); lockItem(42, 'live');
  governingFixture(42);
  const watch = suspendLiveWatch(42, prepareLiveWait(42, 'live', randomUUID(), 42), 'live');
  const target = designTarget(getItem(42))!;
  const receipt = beginLiveInteraction(42, watch, 'live', { kind: 'feedback', target, author: 'Person', summary: 'Keep the old API compatible' });
  stopLiveWatch(42, watch, 'live');
  lockItem(42, 'background');
  return { target, receipt };
}

describe('feedback continuation under fresh ownership', () => {
  it('reconciles and consumes stopped-session feedback before background publication', () => {
    const { target, receipt } = pending();
    assert.equal(readDesignFeedback(42, 'background').interaction?.summary, 'Keep the old API compatible');
    recordDesignFeedback(42, 'background', receipt.interactionId, 121);
    assert.throws(() => publishDesignRequest(42, 'background', target, 2, new Date(Date.now() + 1000).toISOString()),
      { code: 'ASDF_DESIGN_REVISION_PENDING' });
    feedbackResolutionFixture(42, receipt.interactionId, 'Revised hld.md to preserve the old API');
    consumeDesignFeedback(42, 'background', receipt.interactionId, 'Revised hld.md to preserve the old API');
    const requestedAt = new Date(Date.now() + 1000).toISOString();
    designPublicationFixture(42, target, 2, requestedAt);
    publishDesignRequest(42, 'background', target, 2, requestedAt);
    assert.equal(getItem(42).hld.pendingFeedback, null);
    assert.equal(getItem(42).stage, 'awaiting-approval');
  });
  it('waits for the current shared design owner rather than cycling pending revisions', () => {
    const { receipt } = pending();
    recordDesignFeedback(42, 'background', receipt.interactionId, 122);
    feedbackResolutionFixture(42, receipt.interactionId, 'Recorded and forwarded the change for the current owner');
    consumeDesignFeedback(42, 'background', receipt.interactionId, 'Recorded and forwarded the change for the current owner');
    observeDesignDriver(42, 'background', 'shared', designDriverFixture(42, 'shared'));
    const observedAt = new Date(Date.now() + 5000).toISOString();
    const result = invokeSignals(42, { schemaVersion: 2, kind: 'provider-observation',
      subject: { kind: 'work', key: 'ado:contoso:42' }, provider: 'ado', target: { org: 'contoso', id: 42 },
      revision: 20, observedAt, complete: true, signals: { workItem: { id: 42, assignedToMe: true, stateCategory: 'InProgress' },
        hld: { id: 43, comments: [], stateCategory: 'Completed', stateChangedAt: observedAt } } }, undefined, 'background');
    assert.equal(result.to, 'approved');
    assert.equal(getItem(42).hld.pendingFeedback, null);
    assert.equal(getItem(42).ado.hldOwned, true);
    assert.equal(getItem(42).hld.designDriver, 'shared');
  });
  it('continues feedback through CLI preflight and publication without an old live key', () => {
    const { target, receipt } = pending();
    const cli = (name: string, ...args: string[]) => runCli(name, '-Id', '42', '-Owner', 'background', ...args);
    const info = cli('design-feedback-info');
    assert.equal(info.code, 0, JSON.stringify(info.json));
    assert.equal(info.json.interaction.summary, 'Keep the old API compatible');
    const targetFile = artifactPath(42, 'target.json');
    writeFileSync(targetFile, JSON.stringify(target));
    const publishArgs = ['-File', targetFile, '-Version', '2', '-RequestedAt', new Date(Date.now() + 10000).toISOString()];
    assert.equal(cli('design-request-check', ...publishArgs).json.error, 'ASDF_DESIGN_REVISION_PENDING');
    assert.equal(cli('design-feedback-recorded', '-InteractionId', receipt.interactionId, '-CommentId', '123').code, 0);
    assert.equal(cli('design-request-check', ...publishArgs).json.error, 'ASDF_DESIGN_REVISION_PENDING');
    feedbackResolutionFixture(42, receipt.interactionId, 'Updated the compatibility section');
    assert.equal(cli('design-feedback-consume', '-FeedbackId', receipt.interactionId, '-Summary', 'Updated the compatibility section').code, 0);
    designDriverFixture(42, 'owned');
    assert.equal(cli('design-role', '-Mode', 'owned').code, 0);
    assert.equal(cli('design-request-check', ...publishArgs).code, 0);
    assert.equal(getItem(42).hld.version, 1);
    designPublicationFixture(42, target, 2, publishArgs[5]);
    assert.equal(cli('design-request', ...publishArgs).code, 0);
    assert.equal(getItem(42).hld.version, 2);
    assert.equal(cli('design-feedback-recorded', '-InteractionId', receipt.interactionId, '-CommentId', '123').code, 0);
    assert.equal(getItem(42).hld.pendingFeedback, null);
  });
});
