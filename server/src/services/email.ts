import { Resend } from 'resend';

const resend = new Resend(process.env.RESEND_API_KEY || '');

export async function sendEmail(options: {
	to: string;
	subject: string;
	html: string;
	from?: string;
}) {
	if (!process.env.RESEND_API_KEY) {
		console.warn('[email] RESEND_API_KEY not set — skipping email');
		return null;
	}

	const { data, error } = await resend.emails.send({
		from: options.from || 'meetmarket.io <noreply@meetmarket.io>',
		to: options.to,
		subject: options.subject,
		html: options.html,
	});

	if (error) {
		console.error('[email] Send failed:', error);
		throw error;
	}

	console.log('[email] Sent to', options.to, 'id:', data?.id);
	return data;
}
