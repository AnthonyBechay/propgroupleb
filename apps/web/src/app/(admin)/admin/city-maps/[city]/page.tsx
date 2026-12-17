import { notFound } from 'next/navigation'
import { cityMap } from '@/lib/city-maps'
import { CityMapView } from './CityMapView'

/**
 * "Understand <city>" — the city explained on a map, for whoever is selling it.
 * The data is in `lib/city-maps`; this page knows nothing about any one city.
 *
 * It takes the whole window (see AdminLayoutClient): the map is shown to
 * clients, so the back-office menu and header are not drawn around it.
 */
export async function generateMetadata({ params }: { params: Promise<{ city: string }> }) {
  const { city: slug } = await params
  const city = cityMap(slug)
  return { title: city ? `Understand ${city.city}` : 'City map' }
}

export default async function CityMapPage({ params }: { params: Promise<{ city: string }> }) {
  const { city: slug } = await params
  const city = cityMap(slug)
  if (!city) notFound()
  return <CityMapView city={city} />
}
