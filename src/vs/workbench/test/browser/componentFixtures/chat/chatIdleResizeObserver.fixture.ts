/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { CodeWindow } from '../../../../../base/browser/window.js';
import { ChatInputPart } from '../../../../contrib/chat/browser/widget/input/chatInputPart.js';
import { observeChatInputHeightForLayout } from '../../../../contrib/chat/browser/widget/chatWidget.js';
import { ComponentFixtureContext, defineComponentFixture, defineThemedFixtureGroup } from '../fixtureUtils.js';
import { renderChatWidget } from './chatWidget.fixture.js';

interface IGeometrySnapshot {
	readonly width: number;
	readonly height: number;
	readonly clientWidth: number;
	readonly clientHeight: number;
	readonly scrollWidth: number;
	readonly scrollHeight: number;
	readonly isConnected: boolean;
	readonly depth: number;
}

interface IObserverTrace {
	readonly id: number;
	readonly creationStack: string;
	callbacks: number;
	readonly targets: Set<Element>;
}

interface IGeometryEdge {
	readonly observerId: number;
	readonly target: string;
	readonly before: IGeometrySnapshot;
	readonly after: IGeometrySnapshot;
}

interface IFrameChange {
	readonly frame: number;
	readonly target: string;
	readonly before: IGeometrySnapshot;
	readonly after: IGeometrySnapshot;
}

const geometryEdgeLimit = 500;
const frameChangeLimit = 500;

function elementDepth(element: Element): number {
	let depth = 0;
	for (let current: Element | null = element; current; current = current.parentElement) {
		depth++;
	}
	return depth;
}

function snapshotGeometry(element: Element): IGeometrySnapshot {
	const rect = element.getBoundingClientRect();
	const htmlElement = dom.isHTMLElement(element) ? element : undefined;
	return {
		width: rect.width,
		height: rect.height,
		clientWidth: htmlElement?.clientWidth ?? 0,
		clientHeight: htmlElement?.clientHeight ?? 0,
		scrollWidth: htmlElement?.scrollWidth ?? 0,
		scrollHeight: htmlElement?.scrollHeight ?? 0,
		isConnected: element.isConnected,
		depth: elementDepth(element),
	};
}

function sameGeometry(a: IGeometrySnapshot, b: IGeometrySnapshot): boolean {
	return a.width === b.width
		&& a.height === b.height
		&& a.clientWidth === b.clientWidth
		&& a.clientHeight === b.clientHeight
		&& a.scrollWidth === b.scrollWidth
		&& a.scrollHeight === b.scrollHeight
		&& a.isConnected === b.isConnected
		&& a.depth === b.depth;
}

function createNativeResizeObserverTracer(targetWindow: CodeWindow): {
	readonly observers: Map<number, IObserverTrace>;
	readonly geometryEdges: IGeometryEdge[];
	readonly frameChanges: IFrameChange[];
	readonly describeTarget: (element: Element) => string;
	readonly sampleFrames: (count: number) => Promise<void>;
	readonly dispose: () => void;
} {
	const originalDescriptor = Object.getOwnPropertyDescriptor(targetWindow, 'ResizeObserver');
	const NativeResizeObserver = targetWindow.ResizeObserver;
	const observers = new Map<number, IObserverTrace>();
	const targetObservers = new Map<Element, Set<number>>();
	const targetIds = new WeakMap<Element, number>();
	const geometryEdges: IGeometryEdge[] = [];
	const frameChanges: IFrameChange[] = [];
	let nextObserverId = 1;
	let nextTargetId = 1;
	let frame = 0;
	let disposed = false;
	let previousFrame = new Map<Element, IGeometrySnapshot>();

	const describeTarget = (element: Element): string => {
		let id = targetIds.get(element);
		if (!id) {
			id = nextTargetId++;
			targetIds.set(element, id);
		}
		const classes = Array.from(element.classList).slice(0, 4).join('.');
		return `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${classes ? `.${classes}` : ''}@${id}`;
	};

	const removeObserverTargets = (observerId: number, targets: Iterable<Element>): void => {
		for (const target of targets) {
			const ids = targetObservers.get(target);
			ids?.delete(observerId);
			if (ids?.size === 0) {
				targetObservers.delete(target);
			}
		}
	};

	class TracingResizeObserver implements ResizeObserver {
		private readonly nativeObserver: ResizeObserver;
		private readonly trace: IObserverTrace;

		constructor(callback: ResizeObserverCallback) {
			const id = nextObserverId++;
			this.trace = {
				id,
				creationStack: new Error().stack?.split('\n').slice(2, 10).join('\n') ?? '',
				callbacks: 0,
				targets: new Set(),
			};
			observers.set(id, this.trace);
			this.nativeObserver = new NativeResizeObserver((entries) => {
				this.trace.callbacks++;
				const before = new Map<Element, IGeometrySnapshot>();
				for (const target of targetObservers.keys()) {
					before.set(target, snapshotGeometry(target));
				}

				callback(entries, this);

				for (const [target, beforeGeometry] of before) {
					const afterGeometry = snapshotGeometry(target);
					if (!sameGeometry(beforeGeometry, afterGeometry) && geometryEdges.length < geometryEdgeLimit) {
						geometryEdges.push({
							observerId: this.trace.id,
							target: describeTarget(target),
							before: beforeGeometry,
							after: afterGeometry,
						});
					}
				}
			});
		}

		observe(target: Element, options?: ResizeObserverOptions): void {
			this.trace.targets.add(target);
			let ids = targetObservers.get(target);
			if (!ids) {
				ids = new Set();
				targetObservers.set(target, ids);
			}
			ids.add(this.trace.id);
			this.nativeObserver.observe(target, options);
		}

		unobserve(target: Element): void {
			this.trace.targets.delete(target);
			removeObserverTargets(this.trace.id, [target]);
			this.nativeObserver.unobserve(target);
		}

		disconnect(): void {
			removeObserverTargets(this.trace.id, this.trace.targets);
			this.trace.targets.clear();
			this.nativeObserver.disconnect();
		}
	}

	Object.defineProperty(targetWindow, 'ResizeObserver', {
		configurable: true,
		writable: true,
		value: TracingResizeObserver,
	});

	const sampleFrames = async (count: number): Promise<void> => {
		for (let index = 0; index < count && !disposed; index++) {
			await new Promise<void>(resolve => targetWindow.requestAnimationFrame(() => resolve()));
			frame++;
			const currentFrame = new Map<Element, IGeometrySnapshot>();
			for (const target of targetObservers.keys()) {
				const geometry = snapshotGeometry(target);
				currentFrame.set(target, geometry);
				const before = previousFrame.get(target);
				if (before && !sameGeometry(before, geometry) && frameChanges.length < frameChangeLimit) {
					frameChanges.push({
						frame,
						target: describeTarget(target),
						before,
						after: geometry,
					});
				}
			}
			previousFrame = currentFrame;
		}
	};

	return {
		observers,
		geometryEdges,
		frameChanges,
		describeTarget,
		sampleFrames,
		dispose: () => {
			disposed = true;
			if (originalDescriptor) {
				Object.defineProperty(targetWindow, 'ResizeObserver', originalDescriptor);
			} else {
				Reflect.deleteProperty(targetWindow, 'ResizeObserver');
			}
		},
	};
}

async function renderInputHeightAncestorFeedback(context: ComponentFixtureContext): Promise<void> {
	const targetWindow = dom.getWindow(context.container);
	const tracer = createNativeResizeObserverTracer(targetWindow);
	context.disposableStore.add(toDisposable(() => tracer.dispose()));

	let inputPart: ChatInputPart | undefined;
	let session: HTMLElement | undefined;
	await renderChatWidget(context, {
		messages: [],
		width: 720,
		height: 600,
		decorateSessionBeforeInput: value => {
			session = value;
			const observer = context.disposableStore.add(new dom.DisposableResizeObserver('IdleResizeObserverTrace.sessionHeight', () => { }, targetWindow));
			context.disposableStore.add(observer.observe(value));
		},
		decorateInputPart: part => inputPart = part,
	});

	if (!inputPart || !session) {
		throw new Error('Input-height ancestor feedback fixture did not initialize');
	}
	const renderedInputPart = inputPart;
	const observedSession = session;
	context.disposableStore.add(observeChatInputHeightForLayout(
		observedSession,
		renderedInputPart.height,
		() => true,
		() => observedSession.style.paddingBottom = `${renderedInputPart.height.get()}px`,
	));

	const controls = dom.append(context.container, dom.$('.idle-resize-observer-trace'));
	const runButton = dom.append(controls, dom.$<HTMLButtonElement>('button.idle-resize-observer-run'));
	runButton.type = 'button';
	runButton.textContent = 'Run input-height feedback probe';
	const status = dom.append(controls, dom.$('span.idle-resize-observer-status'));
	status.role = 'status';
	status.textContent = 'Ready';
	const output = dom.append(controls, dom.$('pre.idle-resize-observer-output'));

	let warningCount = 0;
	const warningContexts = new Set<string>();
	context.disposableStore.add(dom.addDisposableListener(targetWindow, dom.EventType.ERROR, event => {
		if (event instanceof ErrorEvent && event.message.includes('ResizeObserver loop')) {
			warningCount++;
			warningContexts.add(dom.getRecentDisposableResizeObserverContextForLoopError(event.message, targetWindow) ?? event.message);
		}
	}));

	const run = async (): Promise<void> => {
		runButton.disabled = true;
		status.textContent = 'Running input-height feedback probe...';
		await tracer.sampleFrames(2);
		renderedInputPart.inputEditor.setValue(Array.from({ length: 12 }, (_, index) => `ResizeObserver feedback line ${index + 1}`).join('\n'));
		renderedInputPart.layout(720);
		await tracer.sampleFrames(30);

		const summary = {
			warningCount,
			warningContexts: Array.from(warningContexts).sort(),
			observers: Array.from(tracer.observers.values(), observer => ({
				id: observer.id,
				callbacks: observer.callbacks,
				targets: Array.from(observer.targets, tracer.describeTarget).sort(),
				creationStack: observer.creationStack,
			})),
			geometryEdges: tracer.geometryEdges,
			frameChanges: tracer.frameChanges,
		};
		const serialized = JSON.stringify(summary);
		output.textContent = JSON.stringify(summary, undefined, 2);
		output.dataset['trace'] = serialized;
		output.dataset['warningCount'] = String(warningCount);
		status.textContent = warningCount > 0 ? 'Completed with warnings' : 'Completed without warnings';
		runButton.disabled = false;
	};

	context.disposableStore.add(dom.addDisposableListener(runButton, dom.EventType.CLICK, () => {
		void run();
	}));
}

export default defineThemedFixtureGroup({ path: 'chat/widget/' }, {
	InputHeightAncestorFeedback: defineComponentFixture({
		labels: { kind: 'animated' },
		virtualTime: { enabled: false },
		render: renderInputHeightAncestorFeedback,
	}),
});
