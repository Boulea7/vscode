/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { expect, test } from '@playwright/test';
import { openFixture } from './utils.js';

test('stacked input-height relayout runs outside ResizeObserver delivery', async ({ page }) => {
	await openFixture(page, 'chat/widget/chatIdleResizeObserver/InputHeightAncestorFeedback/Dark', '.idle-resize-observer-trace');
	await page.getByRole('button', { name: 'Run input-height feedback probe' }).click();
	await expect(page.getByRole('status')).toContainText(/Completed/, { timeout: 120_000 });

	const output = page.locator('.idle-resize-observer-output');
	const trace = await output.getAttribute('data-trace');
	if (!trace) {
		throw new Error('Input-height feedback trace was not produced');
	}
	const summary = JSON.parse(trace) as { warningCount: number; observers: Array<{ id: number; targets: string[] }>; geometryEdges: Array<{ observerId: number; target: string }> };
	await test.info().attach('input-height-ancestor-feedback.json', {
		body: Buffer.from(trace),
		contentType: 'application/json',
	});
	console.log(`[idle-resize-observer:ancestor-feedback] warnings=${summary.warningCount}; edges=${summary.geometryEdges.length}`);
	const inputObserver = summary.observers.find(observer => observer.targets.some(target => target.includes('interactive-input-part')));
	if (!inputObserver) {
		throw new Error('ChatInputPart ResizeObserver was not traced');
	}
	const finalGeometry = await page.locator('.interactive-session').evaluate(session => {
		const input = session.querySelector<HTMLElement>('.interactive-input-part');
		return {
			inputHeight: input?.offsetHeight,
			publishedHeight: Number.parseFloat((session as HTMLElement).style.paddingBottom),
		};
	});
	expect(summary.warningCount).toBe(0);
	expect(summary.geometryEdges.some(edge => edge.observerId === inputObserver.id && edge.target.includes('interactive-session'))).toBe(false);
	expect(finalGeometry.publishedHeight).toBe(finalGeometry.inputHeight);
});
