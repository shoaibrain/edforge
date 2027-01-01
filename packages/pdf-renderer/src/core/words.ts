const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function upTo999(n: number): string {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const tail = rest < 20 ? ONES[rest] : [TENS[Math.floor(rest / 10)], ONES[rest % 10]].filter(Boolean).join('-');
  return [hundreds ? `${ONES[hundreds]} hundred` : '', tail].filter(Boolean).join(' ');
}

/** Whole numbers in the lakh and crore system. */
function southAsian(n: number): string {
  if (n === 0) return 'zero';
  const crore = Math.floor(n / 1e7);
  const lakh = Math.floor(n / 1e5) % 100;
  const thousand = Math.floor(n / 1000) % 100;
  return [
    crore ? `${southAsian(crore)} crore` : '',
    lakh ? `${upTo999(lakh)} lakh` : '',
    thousand ? `${upTo999(thousand)} thousand` : '',
    upTo999(n % 1000),
  ]
    .filter(Boolean)
    .join(' ');
}

/** A rupee amount in English words, or undefined for another currency. */
export function rupeesInWords(amount: number, currency: string): string | undefined {
  if (!['NPR', 'INR'].includes(currency) || !(amount >= 0)) return undefined;
  const paisaTotal = Math.round(amount * 100);
  const rupees = Math.floor(paisaTotal / 100);
  const paisa = paisaTotal % 100;
  const words = `${southAsian(rupees)} rupees${paisa ? ` and ${southAsian(paisa)} paisa` : ''} only`;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
