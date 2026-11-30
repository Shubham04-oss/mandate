// The part of Amazon's DCV Web Client SDK the live browser view uses
// (https://docs.aws.amazon.com/dcv/latest/websdkguide).

export type DcvConnection = {
	disconnect(): void;
	requestDisplayLayout?(
		layout: {
			name: string;
			rect: { x: number; y: number; width: number; height: number };
			primary: boolean;
		}[],
	): void;
};

type SearchParams = () => URLSearchParams;

declare const dcv: {
	LogLevel: { ERROR: number; WARN: number; INFO: number };
	setLogLevel(level: number): void;
	authenticate(
		url: string,
		callbacks: {
			promptCredentials: () => void;
			error: (auth: unknown, error: { message?: string } | undefined) => void;
			success: (
				auth: unknown,
				result: { sessionId?: string; authToken?: string }[],
			) => void;
			httpExtraSearchParams?: SearchParams;
		},
	): unknown;
	connect(options: {
		url: string;
		sessionId: string;
		authToken: string;
		divId: string;
		baseUrl: string;
		observers?: { httpExtraSearchParams?: SearchParams };
		callbacks?: {
			firstFrame?: () => void;
			disconnect?: (reason: { message?: string; code?: number }) => void;
		};
	}): Promise<DcvConnection>;
};

export default dcv;
