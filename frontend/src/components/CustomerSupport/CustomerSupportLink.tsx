import { ExternalLink } from 'lucide-react'
import { FaWhatsapp } from 'react-icons/fa'

export function CustomerSupportLink({ whatsappNumber }: { whatsappNumber?: string | null }) {
  const whatsappUrl = whatsappNumber && /^\+[1-9]\d{7,14}$/.test(whatsappNumber)
    ? `https://wa.me/${whatsappNumber.slice(1)}`
    : null

  return (
    <a href={whatsappUrl || 'https://www.ristak.com/soporte'} target="_blank" rel="noopener noreferrer" data-btn="" data-v="secondary" data-size="sm">
      {whatsappUrl ? <FaWhatsapp size={16} aria-hidden="true" /> : <ExternalLink size={14} aria-hidden="true" />}
      {whatsappUrl ? 'Abrir WhatsApp' : 'Contactar a soporte'}
    </a>
  )
}
