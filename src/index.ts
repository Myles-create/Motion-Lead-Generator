import 'dotenv/config';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { ApifyClient } from 'apify-client';
import { stringify } from 'csv-stringify';
import pLimit from 'p-limit';
import { OpenAI } from 'openai';

const app = Fastify({ logger: true });

await app.register(sensible);
await app.register(helmet);
await app.register(cors, { origin: true });
await app.register(rateLimit, { max: 60, timeWindow: '1 minute' });

const env = z
  .object({
    APIFY_TOKEN: z.string().min(1),
    OPENAI_API_KEY: z.string().min(1),
    PORT: z.string().default('3000'),
    OPENAI_CONCURRENCY: z.string().default('4'),
  })
  .parse(process.env);

const apifyClient = new ApifyClient({ token: env.APIFY_TOKEN });
const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });
const concurrency = Math.max(1, parseInt(env.OPENAI_CONCURRENCY, 10) || 4);

const LeadsInputSchema = z.object({
  searchUrls: z.array(z.string().url()).min(1),
  maxPages: z.number().int().positive().optional(),
  maxResults: z.number().int().positive().optional(),
});

type LeadsInput = z.infer<typeof LeadsInputSchema>;

app.get('/health', async () => ({ ok: true }));

app.post('/leads', async (request, reply) => {
  const parse = LeadsInputSchema.safeParse(request.body);
  if (!parse.success) {
    return reply.badRequest('Invalid input');
  }
  const input = parse.data;

  const actorId = 'code_crafter/apollo-io-scraper';

  // Start actor run
  const run = await apifyClient.actor(actorId).call({
    searchUrls: input.searchUrls.map((url) => ({ url })),
    maxPages: input.maxPages ?? 1,
    maxResults: input.maxResults,
  });

  const datasetId = run.defaultDatasetId;
  if (!datasetId) {
    return reply.internalServerError('Dataset not found from actor run');
  }

  // Fetch items from dataset with pagination
  const allItems: unknown[] = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { items } = await apifyClient
      .dataset(datasetId)
      .listItems({ clean: true, limit: pageSize, offset });
    allItems.push(...items);
    offset += items.length;
    if (items.length < pageSize) break;
    if (input.maxResults && allItems.length >= input.maxResults) break;
  }

  type Lead = Record<string, unknown> & {
    company_name?: string;
    website_url?: string;
    industry?: string;
    city?: string;
    state?: string;
    country?: string;
    contact_name?: string;
    title?: string;
    email?: string;
    linkedin_url?: string;
  };

  const leads: Lead[] = (input.maxResults
    ? allItems.slice(0, input.maxResults)
    : allItems) as Lead[];

  const limiter = pLimit(concurrency);

  async function generateMessage(lead: Lead): Promise<string> {
    const company = lead.company_name || 'your company';
    const industry = lead.industry || '';
    const website = lead.website_url || '';
    const person = lead.contact_name || '';
    const title = lead.title || '';
    const location = [lead.city, lead.state, lead.country].filter(Boolean).join(', ');

    const system =
      'You are a concise B2B SDR. Write a warm, personalized 3-4 sentence welcome message for first contact. Avoid fluff. Be specific to the company, role, and industry. Keep under 600 characters.';
    const user = `Company: ${company}\nIndustry: ${industry}\nWebsite: ${website}\nContact: ${person} ${title ? `(${title})` : ''}\nLocation: ${location}`;

    try {
      const completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content:
              user +
              '\n\nTask: Draft a short welcome/outreach message that references one or two specifics and suggests a simple next step. No placeholders.',
          },
        ],
        temperature: 0.7,
        max_tokens: 220,
      });
      return completion.choices[0]?.message?.content?.trim() ?? '';
    } catch (error) {
      app.log.warn({ err: error, company: lead.company_name }, 'OpenAI generation failed for a lead');
      return '';
    }
  }

  const enriched = await Promise.all(
    leads.map((lead) =>
      limiter(async () => ({ ...lead, personalized_message: await generateMessage(lead) }))
    )
  );

  // Prepare CSV columns
  const columns = [
    'company_name',
    'industry',
    'website_url',
    'contact_name',
    'title',
    'email',
    'linkedin_url',
    'city',
    'state',
    'country',
    'personalized_message',
  ];

  reply.header('Content-Type', 'text/csv');
  reply.header('Content-Disposition', 'attachment; filename="leads.csv"');

  const stringifier = stringify({ header: true, columns });
  stringifier.on('error', (err) => app.log.error({ err }, 'CSV stringify error'));

  for (const row of enriched) {
    const out: Record<string, string> = {};
    for (const col of columns) {
      const value = (row as Record<string, unknown>)[col];
      out[col] = value == null ? '' : String(value);
    }
    stringifier.write(out);
  }
  stringifier.end();

  return reply.send(stringifier);
});

const port = parseInt(env.PORT, 10) || 3000;
app
  .listen({ port, host: '0.0.0.0' })
  .then(() => app.log.info(`Server running on :${port}`))
  .catch((err) => {
    app.log.error(err, 'Failed to start server');
    process.exit(1);
  });


