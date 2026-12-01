import { PrismaClient } from '@prisma/client';
import { PrismaLibSQL } from '@prisma/adapter-libsql';
import { createClient } from '@libsql/client';
import * as dotenv from 'dotenv';
import { resolve } from 'path';

dotenv.config({ path: resolve('../../.env') });

const tursoUrl = process.env.TURSO_DATABASE_URL;
let prisma;
if (tursoUrl && (tursoUrl.startsWith("libsql://") || tursoUrl.startsWith("https://"))) {
  const libsql = createClient({
    url: tursoUrl,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
  const adapter = new PrismaLibSQL(libsql);
  prisma = new PrismaClient({ adapter });
} else {
  prisma = new PrismaClient();
}

const stores = [
  { name: "Total Wine & More - Littleton",       address: "5136 S Wadsworth Blvd, Littleton, CO 80123",          lat: 39.5847, lng: -105.0813 },
  { name: "Total Wine & More - Centennial",      address: "9505 E County Line Rd, Centennial, CO 80112",         lat: 39.5641, lng: -104.8872 },
  { name: "Klix Wine and Spirits",               address: "6945 Mesa Ridge Pkwy Suite 100, Fountain, CO 80817", lat: 38.6830, lng: -104.7002 },
  { name: "Woodmen Wine & Liquor",               address: "3502 Hartsel Dr, Colorado Springs, CO 80920",         lat: 38.9443, lng: -104.7230 },
  { name: "Falcon Liquor Outlet",                address: "7344 McLaughlin Rd, Falcon, CO 80831",                lat: 38.9343, lng: -104.5742 },
  { name: "Meridian Ranch Liquors",              address: "11890 Stapleton, Peyton, CO 80831",                   lat: 38.9251, lng: -104.5411 },
  { name: "Cheers Liquor Mart",                  address: "1105 N Circle Drive, Colorado Springs, CO 80909",     lat: 38.8674, lng: -104.7836 },
  { name: "Twins Wine & Liquor",                 address: "2713 Janitell Rd, Colorado Springs, CO 80906",        lat: 38.7996, lng: -104.7942 },
  { name: "Hope Spirits",                        address: "7065 Austin Bluffs Pkwy, Colorado Springs, CO 80923", lat: 38.9332, lng: -104.7414 },
  { name: "Coaltrain Fine Wine, Craft Beer & Spirits", address: "330 W Uintah St, Colorado Springs, CO 80905",     lat: 38.8364, lng: -104.8336 },
  { name: "Tuscany Wine & Spirits, vape",              address: "6130 Austin Bluffs Pkwy, Colorado Springs, CO 80918", lat: 38.9203, lng: -104.7631 },
  { name: "Liquor & Smoker City",                      address: "1506 N Academy Blvd, Colorado Springs, CO 80909",     lat: 38.8547, lng: -104.7570 },
  { name: "Liquor Depot",                              address: "5984 Stetson Hills Blvd, Colorado Springs, CO 80923",  lat: 38.9135, lng: -104.7168 },
];

async function main() {
  // Find or create Colorado market
  let market = await prisma.market.findFirst({
    where: { name: { contains: 'Colorado' } }
  });

  if (!market) {
    console.log('⚠️  Colorado market not found. Creating it...');
    market = await prisma.market.create({
      data: { name: 'Colorado', timezone: 'America/Denver' }
    });
    console.log(`✅ Created market: Colorado (${market.id})`);
  } else {
    console.log(`✅ Found market: ${market.name} (${market.id})`);
  }

  console.log('');
  let created = 0, skipped = 0;

  for (const store of stores) {
    const existing = await prisma.store.findFirst({ where: { name: store.name } });
    if (existing) {
      console.log(`⏭  Skipping (exists): ${store.name}`);
      skipped++;
      continue;
    }
    await prisma.store.create({
      data: { name: store.name, address: store.address, latitude: store.lat, longitude: store.lng, radius: 100, timezone: 'America/Denver', marketId: market.id }
    });
    console.log(`✅ Added: ${store.name}`);
    created++;
  }

  console.log(`\n🎉 Done! Created: ${created}, Skipped: ${skipped}`);
}

main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
