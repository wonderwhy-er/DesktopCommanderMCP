import { connect, type IClientOptions, type MqttClient } from "mqtt";

// Ids become literal topic segments; reject separators and MQTT wildcards.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CONNECT_TIMEOUT_MS = 10_000;

// Older publishers omit both route fields. Their optional legacy flag is never used for execution.
type LegacyDoorbellExecution = {
	execute_via_broadcast?: never;
	execute_via_mqtt?: never;
	IS_MQTT_EXECUTION_ENABLED?: boolean;
};

export type DoorbellExecution =
	| LegacyDoorbellExecution
	| { execute_via_broadcast: true; execute_via_mqtt: false }
	| { execute_via_broadcast: false; execute_via_mqtt: true };

/** Both transports require exactly one selected route. Only a fully absent pair is legacy. */
export function validDoorbellExecution(payload: DoorbellExecution): boolean {
	if (!("execute_via_broadcast" in payload) && !("execute_via_mqtt" in payload)) {
		return !("IS_MQTT_EXECUTION_ENABLED" in payload) || typeof payload.IS_MQTT_EXECUTION_ENABLED === "boolean";
	}
	return !("IS_MQTT_EXECUTION_ENABLED" in payload) &&
		typeof payload.execute_via_broadcast === "boolean" &&
		typeof payload.execute_via_mqtt === "boolean" &&
		payload.execute_via_broadcast !== payload.execute_via_mqtt;
}

export type MqttDoorbell = DoorbellExecution & {
	call_id: string;
	user_id: string;
	device_id: string;
};

const MQTT_DOORBELL_FIELDS = new Set([
	"call_id", "user_id", "device_id",
	"execute_via_broadcast", "execute_via_mqtt", "IS_MQTT_EXECUTION_ENABLED",
]);

export interface MqttConfig {
	url: string;
	options: IClientOptions;
}

/** Connect using the enrolled device identity and the system's trusted broker certificates. */
export function createMqttConfig(credentials: {
	url: string;
	cert: string;
	key: string;
}): MqttConfig {
	let url: URL;
	try {
		url = new URL(credentials.url);
	} catch {
		throw new Error("MQTT broker configuration requires a valid URL");
	}
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.pathname && url.pathname !== "/")
	) {
		throw new Error(
			"MQTT broker URL must not contain credentials, paths, or query parameters",
		);
	}
	if (url.protocol !== "mqtts:")
		throw new Error("MQTT broker URL must use mqtts://");
	if (!credentials.cert || !credentials.key) {
		throw new Error(
			"MQTT requires an enrolled device certificate and private key",
		);
	}
	// Clean sessions avoid backlog replay; reconnects must obtain a fresh SUBACK before admission.
	const options: IClientOptions = {
		protocolVersion: 4,
		clean: true,
		keepalive: 30,
		connectTimeout: CONNECT_TIMEOUT_MS,
		resubscribe: false,
		queueQoSZero: false,
		cert: credentials.cert,
		key: credentials.key,
		rejectUnauthorized: true,
	};
	return { url: url.toString(), options };
}

/** Match the server publisher's exact device topic without granting wildcard subscriptions. */
export function mqttDoorbellTopic(userId: string, deviceId: string): string {
	if (!ID.test(userId) || !ID.test(deviceId))
		throw new Error("Invalid MQTT device identity");
	return `dc/mqtt/v1/users/${userId}/devices/${deviceId}/new_call`;
}

/** A per-device subscription that validates and observes shadow notifications. */
export class MqttTransport {
	private client: MqttClient | null = null;
	private stopped = false;
	private ready = false;
	private cancelStart: (() => void) | null = null;
	private readonly topic: string;

	/** Bind verified registration identity and RemoteChannel's delivery/readiness callbacks once. */
	constructor(
		private readonly config: MqttConfig,
		private readonly userId: string,
		private readonly deviceId: string,
		private readonly onDoorbell: (payload: MqttDoorbell) => Promise<void>,
		private readonly onReady: (ready: boolean) => Promise<void>,
		private readonly onMalformed: () => void = () => {},
		/** Called when the receiver stops itself after start() resolved, so RemoteChannel can restart MQTT. */
		private readonly onFailed: () => void = () => {},
	) {
		this.topic = mqttDoorbellTopic(userId, deviceId);
	}

	/** Make one connection attempt and resolve after QoS 1 SUBACK and the readiness update. */
	async start(): Promise<void> {
		if (this.client || this.stopped) {
			throw new Error("MQTT receiver already started or stopped");
        }
		// Log only the hostname: credentials and raw broker errors must stay out of logs.
		console.debug(
			"[MQTT] Connecting to broker:",
			new URL(this.config.url).hostname,
		);
		const client = connect(this.config.url, {
			...this.config.options,
			reconnectPeriod: 0, // MQTT.js IClientOptions.reconnectPeriod: 0 ms disables automatic retries. RemoteChannel schedules them.
			// Stable identity also lets an AWS policy restrict this certificate's Connect permission.
			clientId: `dc-device-${this.deviceId}`,
		});
		this.client = client;
		// Each result publish in flight adds a "close" and a "packetsend" listener, so 140 allows about
		// 70 at once. Passing it only prints Node's MaxListeners warning; no message is dropped.
		client.setMaxListeners(140); 
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			// Startup has several competing exits; settle once and always cancel its timer.
			const finish = (error?: Error) => {
				if (settled) {
                    return;
                }
				settled = true;
				clearTimeout(timer);
				this.cancelStart = null;
				if (error) {
                    reject(error);
                } else { 
                    resolve(); 
                }
			};
			// Report a startup failure through start(), and a later disconnect through onFailed().
			const stopWithError = (error: Error) => {
				if (this.stopped) return;
				const alreadyStarted = settled;
				finish(error);
				void this.stop().catch(() => {});
				if (alreadyStarted) this.onFailed();
			};
			// A connected socket without a granted subscription must not hang device startup.
			const timer = setTimeout(() => stopWithError(new Error("MQTT connection/subscription timed out")),
				this.config.options.connectTimeout ?? CONNECT_TIMEOUT_MS);
			this.cancelStart = () => finish(new Error("MQTT receiver stopped"));
			client.once("connect", () => {
				if (this.stopped) {
                    return;
                }
				// A TCP connection alone cannot receive commands.
				client.subscribe(this.topic, { qos: 1 }, (error, granted) => {
					if (this.stopped || !client.connected) {
                        return;
                    }
					if (
						error ||
						granted?.length !== 1 ||
						granted[0].topic !== this.topic ||
						granted[0].qos !== 1
					) {
						stopWithError(new Error("MQTT device subscription refused"));
						return;
					}
					// Reject downgraded/foreign grants above, then let RemoteChannel persist capability.
					// Recheck after that await so a stop/close cannot resolve stale startup as ready.
					this.ready = true;
					void this.onReady(true)
						.then(() => {
							if (!this.stopped && this.ready) {
								// Report usable command delivery only after the broker grants the subscription.
								console.debug(
									"[MQTT] Connected and subscribed; receiving doorbells",
								);
								finish();
							}
						})
						.catch(() => stopWithError(new Error("MQTT readiness update failed")));
				});
			});
			client.once("close", () => stopWithError(new Error("MQTT connection closed")));
			// Raw TLS/broker errors can include certificate paths or broker-provided sensitive text.
			client.on("error", () => {});
			// Treat broker input as untrusted before RemoteChannel performs any database read.
			// Reject retained backlog and oversized data before parsing, then enforce exact identity.
			client.on("message", (topic, bytes, packet) => {
				console.debug("[MQTT] Doorbell received");
				const invalid = () => {
					try {
						this.onMalformed();
					} catch {
						/* analytics is best effort */
					}
				};
				if (this.stopped || !this.ready) return;
				if (topic !== this.topic || packet.retain) {
					invalid();
					return;
				}
				let payload: MqttDoorbell;
				try {
					// MQTT over TLS hands over whole packets, so a payload can't arrive in part; its shape is checked below.
					payload = JSON.parse(bytes.toString("utf8"));
				} catch {
					invalid();
					return;
				}
				if (
					typeof payload?.call_id !== "string" ||
					!ID.test(payload.call_id) ||
					payload.user_id !== this.userId ||
					payload.device_id !== this.deviceId ||
					!validDoorbellExecution(payload) ||
					Object.keys(payload).some(key => !MQTT_DOORBELL_FIELDS.has(key))
				) {
					invalid();
					return;
				}
				void this.onDoorbell(payload).catch(() => {});
			});
		});
	}

	/** Stop reconnects, reject pending startup and withdraw readiness on sign-out/shutdown. */
	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		this.ready = false;
		this.cancelStart?.();
		// Force socket closure: teardown must not wait for broker acknowledgements.
		this.client?.end(true);
		this.client = null;
		await this.onReady(false);
	}
}
