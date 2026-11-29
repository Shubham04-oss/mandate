/**
 * Readies the HTML for Outlook on Windows: 96 DPI (so it does not rescale on large displays) and
 * PNGs allowed, in the Office namespace. Also drops React's render markers.
 */
export function forOutlook(html: string): string {
  return html
    .replace(/<!--\/?\$-->|<!--\/?(html|head|body)-->/g, "")
    .replace("<html ", '<html xmlns:o="urn:schemas-microsoft-com:office:office" ')
    .replace(
      "</head>",
      "<!--[if mso]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]--></head>",
    );
}
