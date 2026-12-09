import React, { useState } from 'react';
import { 
  X, 
  BookOpen, 
  Tag, 
  Zap, 
  ImageIcon, 
  Eye, 
  Download, 
  Cloud,
  ChevronRight,
  Info,
  CheckCircle2,
  AlertCircle,
  LayoutTemplate,
  Users,
} from 'lucide-react';

interface UserManualProps {
  isOpen: boolean;
  onClose: () => void;
}

type Section = 'preparacion' | 'editor' | 'imagenes' | 'preview' | 'exportacion' | 'edicion' | 'maquetador' | 'usuarios';

export const UserManual: React.FC<UserManualProps> = ({ isOpen, onClose }) => {
  const [activeSection, setActiveSection] = useState<Section>('preparacion');

  if (!isOpen) return null;

  const sections = [
    { id: 'preparacion', title: '1. Preparación InDesign', icon: <Tag size={18} /> },
    { id: 'editor', title: '2. Editor Batch (##)', icon: <Zap size={18} /> },
    { id: 'imagenes', title: '3. Manejo de Imágenes', icon: <ImageIcon size={18} /> },
    { id: 'preview', title: '4. Previsualización', icon: <Eye size={18} /> },
    { id: 'exportacion', title: '5. Exportación y Drive', icon: <Download size={18} /> },
    { id: 'edicion', title: '6. Páginas de la edición', icon: <Cloud size={18} /> },
    { id: 'maquetador', title: '7. Modo maquetador', icon: <LayoutTemplate size={18} /> },
    { id: 'usuarios', title: '8. Usuarios y roles', icon: <Users size={18} /> },
  ];

  const renderContent = () => {
    switch (activeSection) {
      case 'preparacion':
        return (
          <div className="space-y-6">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <Tag className="text-indigo-600" /> Preparación de la Plantilla
            </h3>
            <p className="text-gray-600 leading-relaxed">
              Para que el inyector reconozca dónde debe ir cada texto, es necesario marcar los marcos de texto en InDesign usando <strong>Script Labels</strong> (Etiquetas de Script).
            </p>
            <div className="bg-indigo-50 border-l-4 border-indigo-500 p-4 rounded-r-lg">
              <h4 className="font-bold text-indigo-900 mb-2">Pasos en InDesign:</h4>
              <ol className="list-decimal list-inside space-y-2 text-indigo-800 text-sm">
                <li>Abre el panel: <strong>Ventana {' > '} Utilidades {' > '} Etiqueta de script</strong>.</li>
                <li>Selecciona un marco de texto.</li>
                <li>Escribe el nombre de la etiqueta (ej: <code className="bg-white px-1 rounded border">TITULO1</code>, <code className="bg-white px-1 rounded border">TEXTO1</code>).</li>
                <li>Guarda el documento como <strong>IDML</strong>.</li>
              </ol>
            </div>
            <div className="flex items-start gap-3 bg-amber-50 p-4 rounded-lg text-amber-800 text-sm">
              <Info className="shrink-0" size={18} />
              <p>Evita usar espacios o caracteres especiales en las etiquetas. Usa nombres simples y claros.</p>
            </div>
          </div>
        );
      case 'editor':
        return (
          <div className="space-y-6">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <Zap className="text-yellow-500" /> Dominando el Editor Batch
            </h3>
            <p className="text-gray-600 leading-relaxed">
              Esta es la herramienta principal para los periodistas. Permite volcar todo el contenido del periódico de forma fluida y con control total sobre la extensión.
            </p>
            
            <div className="space-y-4">
              <div className="border border-indigo-100 rounded-xl p-5 bg-indigo-50/50">
                <h4 className="font-bold text-indigo-900 mb-3 flex items-center gap-2">
                  <CheckCircle2 size={18} className="text-indigo-600" /> ¿Cómo funciona la Inyección?
                </h4>
                <p className="text-sm text-indigo-800 mb-3">
                  El sistema busca cada etiqueta <code className="bg-white px-1.5 py-0.5 rounded border border-indigo-200 font-bold">##NOMBRE</code> y toma **todo el texto que escribas debajo** de ella hasta encontrar la siguiente etiqueta.
                </p>
                <div className="bg-gray-900 text-green-400 p-4 rounded-lg text-xs font-mono shadow-inner leading-relaxed">
                  <span className="text-gray-500 italic"># Ejemplo de flujo correcto:</span><br/>
                  <span className="text-indigo-400 font-bold">##TITULO1</span><br/>
                  Los migrantes se reinventan en Colombia<br/><br/>
                  <span className="text-indigo-400 font-bold">##TEXTO1</span><br/>
                  Cientos de venezolanos han logrado establecer...
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 bg-white border border-gray-200 rounded-xl shadow-sm">
                  <h5 className="font-bold text-sm text-gray-900 mb-2 flex items-center gap-2">
                    <Zap size={16} className="text-yellow-500" /> Autocompletado Inteligente
                  </h5>
                  <p className="text-xs text-gray-600 leading-relaxed">
                    Al escribir <code className="text-indigo-600 font-bold">##</code>, aparecerá un menú con todas las etiquetas disponibles en la plantilla IDML. Puedes navegar con las flechas y pulsar <strong>Enter</strong> para insertar una.
                  </p>
                </div>
                <div className="p-4 bg-white border border-gray-200 rounded-xl shadow-sm">
                  <h5 className="font-bold text-sm text-gray-900 mb-2 flex items-center gap-2">
                    <Info size={16} className="text-blue-500" /> Métricas en Tiempo Real
                  </h5>
                  <p className="text-xs text-gray-600 leading-relaxed">
                    Al lado de cada etiqueta aparece un indicador: <code className="text-indigo-600 font-bold italic">Límite → Escrito (±%)</code>. <br/><br/>
                    <span className="text-red-500">● Rojo:</span> Te has pasado del límite de InDesign.<br/>
                    <span className="text-green-600">● Verde:</span> El texto cabe perfectamente.
                  </p>
                </div>
              </div>

              <div className="bg-amber-50 border border-amber-100 p-4 rounded-xl">
                <h4 className="font-bold text-amber-900 text-sm mb-2 flex items-center gap-2">
                  <AlertCircle size={18} /> Consejos para Redactores:
                </h4>
                <ul className="list-disc list-inside space-y-1.5 text-xs text-amber-800 font-medium">
                  <li>No te preocupes por el orden; puedes poner las etiquetas en cualquier secuencia.</li>
                  <li>Usa **negrita** para resaltar partes importantes (en cualquier marco, varias veces por párrafo); el inyector pone la variante negrita de la fuente y los asteriscos no se imprimen ni se cuentan. Los <code className="bg-white px-1 rounded border border-amber-200">**</code> se emparejan de izquierda a derecha y los espacios pegados a ellos quedan fuera de la negrita. Un <code className="bg-white px-1 rounded border border-amber-200">**</code> sin pareja se imprime como texto y el editor lo resalta en ámbar.</li>
                  <li>Los intertítulos los gobierna la plantilla: si el estilo del cuerpo del texto tiene un estilo GREP (por ejemplo, líneas de hasta 40 caracteres con un estilo de carácter), toda línea que cumple la expresión se convierte sola en intertítulo y pasa al estilo de párrafo que se llame igual que ese estilo de carácter (si no existe, queda en el cuerpo y el GREP la formatea). Sin GREP no hay intertítulos automáticos. Para forzar uno escribe la línea con <code className="bg-white px-1 rounded border border-amber-200">=</code> delante (ej. <code className="bg-white px-1 rounded border border-amber-200">=Petro y la reforma</code>); si una línea cumple la expresión pero no es intertítulo, empieza con <code className="bg-white px-1 rounded border border-amber-200">\</code> (ej. <code className="bg-white px-1 rounded border border-amber-200">\Frase corta</code>).</li>
                  <li><strong>Tablas:</strong> copia las celdas de Excel, LibreOffice, Google Sheets o una web y pega en el texto (galera, marco o editor de código): se convierte solo en un bloque <code className="bg-white px-1 rounded border border-amber-200">[tabla]…[/tabla]</code>, con las cifras en formato colombiano (<code className="bg-white px-1 rounded border border-amber-200">120.345</code>, <code className="bg-white px-1 rounded border border-amber-200">45,2 %</code>; con el valor crudo de la celda si el portapapeles lo trae). Una fila por línea, celdas separadas por <code className="bg-white px-1 rounded border border-amber-200">|</code> (un <code className="bg-white px-1 rounded border border-amber-200">|</code> literal: <code className="bg-white px-1 rounded border border-amber-200">\|</code>). Una línea <code className="bg-white px-1 rounded border border-amber-200">--- | ---: | ---:</code> marca las filas de encabezado y la alineación (<code className="bg-white px-1 rounded border border-amber-200">---:</code> a la derecha, <code className="bg-white px-1 rounded border border-amber-200">:---:</code> centrada). <code className="bg-white px-1 rounded border border-amber-200">&lt;&lt;</code> combina la celda con la de la izquierda y <code className="bg-white px-1 rounded border border-amber-200">^^</code> con la de arriba; <code className="bg-white px-1 rounded border border-amber-200"># Título</code> pone un título y las líneas sin barra al final son la fuente (cursiva pequeña). El tipo lo decide solo: <em>tabla real</em> si hay encabezado, celdas combinadas o 4 o más columnas, y <em>texto con tabuladores</em> (cifras alineadas a la derecha o por el decimal) para listas cortas de 2 o 3 columnas; se puede forzar con <code className="bg-white px-1 rounded border border-amber-200">[tabla real]</code> o <code className="bg-white px-1 rounded border border-amber-200">[tabla tabuladores]</code> (<code className="bg-white px-1 rounded border border-amber-200">[tabla tabuladores puntos]</code> añade puntos de relleno). Si la plantilla trae estilos con nombre «TABLA…» (estilos de párrafo, de celda y de tabla: TABLA, TABLA TITULO, TABLA ENCABEZADO, TABLA CUERPO, TABLA NUM, TABLA FUENTE, TABLA TABS) se usan los suyos; lo que falte se añade con un diseño por defecto sobrio (sin bordes verticales, filete fino arriba y abajo, encabezado en negrita con filete inferior, filetes grises finos entre filas, letra del cuerpo a 8 pt). En la galera la tabla se ve como una cuadrícula editable. Una tabla real no cuenta en el contador, <strong>Ajustar</strong> no la toca y, si no cabe en el marco, se avisa («N filas de la tabla no caben»).</li>
                  <li>Para evitar una última línea con una sola palabra corta, la inyección une las dos últimas palabras de cada párrafo con un espacio de no separación (se puede desactivar en Reglas IA).</li>
                  <li>El botón <strong>"Validar Documento"</strong> te avisará si has olvidado alguna etiqueta importante o si hay errores de formato antes de exportar.</li>
                </ul>
              </div>
            </div>
          </div>
        );
      case 'imagenes':
        return (
          <div className="space-y-6">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <ImageIcon className="text-purple-600" /> Manejo de Imágenes
            </h3>
            <p className="text-gray-600">
              Puedes vincular imágenes a marcos de fotos específicos marcados previamente en InDesign.
            </p>
            <ul className="space-y-4">
              <li className="flex gap-3">
                <div className="shrink-0 w-6 h-6 bg-purple-100 text-purple-600 rounded-full flex items-center justify-center text-xs font-bold">1</div>
                <p className="text-sm text-gray-700">Selecciona la pestaña <strong>Imágenes</strong> en el sidebar izquierdo.</p>
              </li>
              <li className="flex gap-3">
                <div className="shrink-0 w-6 h-6 bg-purple-100 text-purple-600 rounded-full flex items-center justify-center text-xs font-bold">2</div>
                <p className="text-sm text-gray-700">Arrastra tus fotos al área de carga o usa el botón de selección.</p>
              </li>
              <li className="flex gap-3">
                <div className="shrink-0 w-6 h-6 bg-purple-100 text-purple-600 rounded-full flex items-center justify-center text-xs font-bold">3</div>
                <p className="text-sm text-gray-700">Asigna un nombre a la imagen que coincida con la etiqueta de InDesign (ej: <code className="text-purple-600 font-bold">FOTO1</code>).</p>
              </li>
            </ul>
            <div className="p-4 bg-purple-50 rounded-xl border border-purple-100">
              <p className="text-xs text-purple-800 leading-relaxed italic">
                * Las imágenes se subirán automáticamente a Google Drive en una carpeta junto con el archivo IDML inyectado.
              </p>
            </div>
          </div>
        );
      case 'preview':
        return (
          <div className="space-y-6">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <Eye className="text-blue-600" /> Previsualización del Resultado
            </h3>
            <p className="text-gray-600">
              Antes de exportar el archivo definitivo, revisa tu página maquetada con el texto ya inyectado. El sistema dibuja la página real y marca cada frame que se queda corto o se desborda.
            </p>
            <div className="space-y-4">
              <div className="flex items-center gap-4 p-4 bg-blue-50 border border-blue-100 rounded-xl">
                <div className="bg-white p-2 rounded-lg shadow-sm">
                  <Eye className="text-blue-600" size={24} />
                </div>
                <div>
                  <h4 className="font-bold text-blue-900 text-sm">Botón "Ver preview del resultado"</h4>
                  <p className="text-xs text-blue-700">Ubicado a la izquierda de "Validar Documento". Abre una ventana con la página en imagen.</p>
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>Cada frame lleva una insignia con <strong>caracteres y palabras actuales / capacidad</strong>, por ejemplo <strong>820/1.100 car · 140/185 pal</strong>.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span><strong className="text-red-600">Rojo</strong>: el texto se desborda. <strong className="text-amber-600">Ámbar</strong>: falta texto (menos del 90 % del frame). <strong className="text-green-600">Verde</strong>: correcto. <strong className="text-gray-500">Gris</strong>: frame vacío.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>Pasa el cursor sobre un frame para ver cuántos caracteres sobran (<strong>+N car</strong>) o faltan.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>Los botones <strong>Marcas</strong> e <strong>Imágenes</strong> activan o quitan las marcas y las fotos cargadas; también puedes cambiar de página y hacer zoom.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>En <strong>Escribir en la página</strong>, el botón <strong>Etiquetas</strong> (ojo) muestra u oculta las etiquetas, los bordes y los avisos de los marcos para ver la página limpia, como saldrá impresa. Con las etiquetas ocultas, el marco bajo el cursor o seleccionado sigue resaltándose y se puede editar igual. El programa recuerda tu última elección.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span><strong>Pantalla completa</strong>: el botón de las flechas (en la barra del editor o en la cabecera) usa la pantalla completa del navegador, así se ocultan las pestañas, las barras del navegador y la cabecera de la ventana, y la barra del editor queda en una sola línea fina (página, Ir a marco, estado, <strong>Etiquetas</strong>, zoom y salir). Se sale con el mismo botón o con <strong>Esc</strong> cuando no hay ningún marco seleccionado (si el navegador no permite capturar Esc, el primer Esc lo usa el navegador para salir). Si el navegador no ofrece pantalla completa, la ventana se maximiza igualmente.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span><strong>Marcos cortos</strong> (títulos, antetítulos, sumarios, leyendas, créditos): al seleccionarlos la vista se acerca y se centra en el marco para que la letra se lea cómoda (~16 px) y escribes en el propio marco. Una <strong>barra flotante</strong> pegada al marco (arriba o abajo, sin taparlo) trae <strong>Negrita</strong>, <strong>Intertítulo</strong> / <strong>No es intertítulo</strong> (solo si el marco los admite), <strong>Reescribir con IA</strong> (si hay clave de IA), el contador (caracteres y palabras, y cuántos sobran o faltan) y el aviso de texto desbordado. <strong>Esc</strong> o un clic fuera del marco devuelven la vista al zoom anterior.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span><strong>Notas de cuerpo</strong> (varias columnas o enlazadas): al seleccionarlas se abre la <strong>galera</strong>, una pantalla dividida con un editor de texto grande a la izquierda (una sola columna, ancho de lectura cómodo, con el texto que no cabe resaltado en rojo claro) y la página real a la derecha, que se sigue actualizando con la nota resaltada. La cabecera de la galera trae el selector de nota, <strong>Negrita</strong>, <strong>Intertítulo</strong>, <strong>No es intertítulo</strong>, <strong>Reescribir con IA</strong>, <strong>Ajustar</strong> / <strong>Deshacer ajuste</strong> y el contador; debajo van los avisos de desborde, de <code>**</code> sin pareja, de intertítulos detectados y de huecos al pie de columna. Arrastra la división (o enfócala y usa las flechas) para repartir el espacio: se recuerda la proporción (40 % texto / 60 % página al principio). Pulsa otra nota en la página para cambiar de nota, un marco corto para escribir en él con zoom, o la <strong>X</strong> (o Esc) para cerrar la galera y volver a la página completa; el botón <strong>Galera</strong> del marco seleccionado (o doble clic, o Ctrl+Intro) la vuelve a abrir.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span><strong>Fotos</strong>: al seleccionar un marco de foto aparece su barra flotante con <strong>Elegir foto</strong> / <strong>Cambiar foto</strong>, <strong>Quitar</strong>, la resolución en ppp y accesos a su <strong>Leyenda</strong> y <strong>Crédito</strong> (llevan a ese marco para escribirlo con zoom). Arrastrar y soltar una imagen sobre el marco sigue funcionando.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span><strong>Teclado</strong>: Tab recorre los marcos y controles; <strong>Alt+↓ / Alt+↑</strong> pasa al marco siguiente o anterior; <strong>F6</strong> lleva el foco a la barra flotante (Esc la devuelve al texto); <strong>Ctrl+Intro</strong> abre la galera (notas de cuerpo) o la barra flotante (marcos cortos y fotos); <strong>Esc</strong> deselecciona; <strong>Ctrl+clic</strong> repetido elige el marco que queda debajo.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>Un panel inferior resume los frames con desborde o con texto de menos, y el botón <strong>Descargar PDF</strong> guarda la página.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>Si el texto no cabe, en <strong>Escribir en la página</strong> aparece un <strong>+</strong> rojo (como en InDesign) en la esquina inferior derecha del último marco de la nota; al pasar el cursor dice cuántos caracteres y palabras sobran, y al hacer clic abres el marco. En el cuadro de texto (del marco y de la galera) y en el editor de texto por lote, el texto que no cabe se resalta en <strong>rojo claro</strong> desde el punto de corte. Se actualiza con cada render, también tras <strong>Ajustar</strong> y <strong>Deshacer ajuste</strong>; mientras escribes, el resaltado se ve atenuado (aproximado) hasta el siguiente render.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>En <strong>Escribir en la página</strong>, <strong>Ajustar</strong> trabaja <em>por marco</em>, en los dos sentidos y <em>por escalones</em>: se detiene en el primero que cuadra la nota. <strong>Escalón A (automático, sin IA y sin cambiar el texto ni el cuerpo)</strong>: primero <em>tracking uniforme</em> en todos los párrafos de cuerpo de la nota (±10 milésimas de em, ampliable hasta ±20 con la etiqueta de documento <code>CUADRAR_TRACKING</code> de la plantilla) y un retoque en 1 a 3 párrafos para cerrar; si no alcanza, <em>escala horizontal</em> del 98 al 102 %; y, si hay un hueco al pie de una columna, se desactiva <em>líneas juntas</em> solo en el párrafo que lo causa. <strong>Nunca deja viudas ni huérfanas</strong>: si quitar un hueco obligaría a dejar una línea suelta, se deja el hueco y se avisa. <strong>Por exceso</strong> (sobra texto) aprieta para recuperar líneas y quitar huecos; <strong>por defecto</strong> (falta texto) abre para llegar al pie de la última columna. Solo se aplica si mejora (menos huecos, menos sobrante o menos vacío al pie, sin empeorar nada) y se guarda en el IDML exportado y en el render. Mensajes: <em>«Ajustado con tracking y escala: 0 huecos»</em>.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>Si tras el escalón A aún falta o sobra texto, <strong>Ajustar</strong> te lo dice y propone el siguiente escalón en la galera (en la página queda un botón compacto bajo la etiqueta del marco que la abre). <strong>Escalón B, intertítulo</strong> (cada uno cuesta unas 2 líneas): <em>«Faltan ~2 líneas: ¿añadir un intertítulo?»</em> propone el mejor punto (entre párrafos, lejos de otros intertítulos y de los extremos, mejor en una columna que no tenga) y, con clave de IA, escribe el texto a partir del párrafo siguiente respetando la longitud de la regla de la plantilla; sin clave (o si la IA falla) lo escribes tú. <em>«Sobran ~3 líneas: ¿quitar un intertítulo?»</em> propone quitar el menos necesario. <strong>Escalón C, IA a medida</strong> (si rechazas B o no hay un punto): la IA propone cambios párrafo a párrafo (recortar una frase o añadir contexto con lo ya dicho, sin inventar datos ni tocar el marcado) y los ves con la diferencia, con <strong>Aceptar</strong> / <strong>Rechazar</strong> en cada uno y <strong>Aceptar todos</strong>. Sin clave de IA se avisa de lo que falta o sobra para que lo resuelvas a mano. Todo son <em>propuestas</em>: ves el efecto medido con DesignCraft («el texto ocupa 2 líneas más») y una previsualización de la nota con el cambio antes de aceptar. Al aceptar es una edición normal del texto (Ctrl+Z la deshace en la galera) y se vuelve a ajustar solo. <strong>Deshacer ajuste</strong> deshace el escalón A.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>En las notas de cuerpo, la etiqueta del marco (y el contador de la galera) avisa cuando faltan o sobran <strong>pocas palabras</strong> para cuadrar las columnas: <em>«faltan ~6 palabras para cuadrar»</em> en ámbar (el texto no llega al pie de la última columna por 1 a 3 líneas) o <em>«sobran ~4 palabras»</em> en rojo (se desborda por 1 a 3 líneas). Se calcula con lo medido en el último render (caracteres por línea y media de caracteres por palabra del texto) y lleva ≈ si has escrito desde entonces. Con <strong>Etiquetas</strong> apagado se oculta como el resto de la etiqueta. Al pulsar <strong>Ajustar</strong> se intenta primero con el escalón A, que casi siempre basta.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>La etiqueta del marco y la galera también avisan de las <strong>líneas sueltas</strong> del último render: <em>«viuda en col. 1»</em> (la última línea de un párrafo, sola arriba de una columna), <em>«huérfana en col. 3»</em> (la primera, sola al pie) y <em>«sílaba suelta al final»</em> (el párrafo acaba en una línea de 3 letras o menos o en un resto tras guion); llevan ≈ si has escrito desde entonces y se ocultan con <strong>Etiquetas</strong> apagado. Con ellas aparece <strong>Ajustar</strong>, que primero intenta recuperarlas con tracking. Con «evitar viudas» activo, la última palabra de cada párrafo de cuerpo no se parte con guion (<code>NoBreak</code> en el IDML). Un marco etiquetado que se queda <em>vacío</em> pierde su ceñido de texto en el IDML (render y exportación), para que no deje un blanco en la nota; de él solo se ve la viñeta del estilo.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>El botón <strong>Ajustar</strong> aparece junto a la etiqueta de cada marco de texto de cuerpo (también de una columna) solo cuando el marco lo necesita (sobra texto, falta texto, tiene huecos al pie de columna, o el texto cabe pero deja 1 a 3 líneas libres al pie de la última columna) y aún no está ajustado; no sale en títulos, leyendas, créditos ni folios. Con <strong>Etiquetas</strong> apagado se oculta como el resto de indicadores, salvo en el marco seleccionado. También está en la cabecera de la galera de la nota, junto a <strong>Deshacer ajuste</strong>. No lo confundas con <strong>Reescribir con IA</strong> (también en la barra del marco y en la galera), que reescribe el texto con IA para acortarlo o alargarlo; <strong>Ajustar</strong> solo cambia el texto si aceptas una propuesta de intertítulo o de la IA (el escalón A nunca lo cambia). El ajuste vale para ese texto y esa configuración de «evitar viudas»: se guarda en el navegador para la plantilla (sobrevive a recargar la página y a volver a cargar la misma plantilla); en una página de la edición se guarda en el servidor junto con la nota y lo ve todo el equipo y va dentro del IDML y del .designcraft exportados. Si editas el texto, el último ajuste se mantiene como punto de partida (tracking uniforme y escala en toda la nota; los retoques por párrafo solo en los párrafos que no cambiaron) y la etiqueta y la galera dicen <em>«≈ ajuste anterior»</em>; no se recalcula solo: el botón <strong>Ajustar</strong> se muestra destacado (azul con borde ámbar) mientras el ajuste esté desactualizado o la nota no cuadre (sobra, falta, huecos, viudas), y lo pulsas cuando quieras. Al escribir no se hace ninguna llamada al servidor. Al exportar a Drive o Nextcloud, si hay notas con el ajuste desactualizado se abre un aviso («TEXTO1 tiene un ajuste desactualizado») con tres opciones: <strong>Ajustar ahora y exportar</strong> (ejecuta el escalón A, sin IA, para esas notas y luego exporta, con un resumen al final), <strong>Exportar así</strong> (exporta con el ajuste anterior como aproximación, exactamente lo que ves en el editor) y <strong>Cancelar</strong>. La exportación local no cambia. Si el problema era sobrante y tras ajustar quedan líneas libres, el mensaje es neutro («Queda ~1 línea libre al pie») y no se propone un intertítulo.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>La pestaña <strong>Plantilla</strong> del editor muestra la plantilla vacía con la capacidad real de cada frame y actualiza los conteos mientras escribes; <strong>Verificar con mi texto</strong> confirma el resultado exacto.</span>
                </div>
              </div>
            </div>
          </div>
        );
      case 'exportacion':
        return (
          <div className="space-y-6">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <Download className="text-green-600" /> Exportación y Google Drive
            </h3>
            <p className="text-gray-600">
              Una vez el texto es correcto, tienes dos formas de obtener el archivo final.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-4 border-2 border-green-100 rounded-xl bg-white hover:border-green-200 transition-colors">
                <div className="flex items-center gap-2 mb-2">
                  <Cloud className="text-purple-600" size={20} />
                  <h4 className="font-bold text-gray-900">Enviar a Diagramación</h4>
                </div>
                <p className="text-xs text-gray-600 leading-relaxed">
                  Sube el IDML, un archivo <strong>.designcraft</strong> con el mismo contenido (mismo nombre base) y las imágenes directamente a la carpeta compartida en Google Drive (si abriste una página desde la carpeta de la edición, va a esa carpeta sin pedir destino y con los nombres <strong>…_final</strong>); la exportación local no cambia. Los ajustes de <strong>Ajustar</strong> siempre se aplican; si el texto de una nota cambió desde que se ajustó, antes de subir se abre un aviso con las notas afectadas y eliges <em>Ajustar ahora y exportar</em> (escalón A, sin IA; al terminar se avisa de las que sigan con sobra o falta de texto), <em>Exportar así</em> (con el ajuste anterior como aproximación) o <em>Cancelar</em>. Las fotos del .designcraft quedan vinculadas por nombre a su carpeta: ábrelo con las fotos al lado. Si falla la conversión a .designcraft el IDML ya queda subido y se avisa. Registra automáticamente quién hizo el cambio.
                </p>
              </div>
              <div className="p-4 border-2 border-indigo-100 rounded-xl bg-white hover:border-indigo-200 transition-colors">
                <div className="flex items-center gap-2 mb-2">
                  <Download className="text-indigo-600" size={20} />
                  <h4 className="font-bold text-gray-900">Exportar IDML</h4>
                </div>
                <p className="text-xs text-gray-600 leading-relaxed">
                  Descarga el archivo IDML modificado directamente a tu computadora para abrirlo manualmente en InDesign.
                </p>
              </div>
            </div>
            <div className="bg-red-50 p-4 rounded-lg flex items-start gap-3 border border-red-100">
              <AlertCircle className="text-red-500 shrink-0" size={18} />
              <p className="text-xs text-red-800">
                <strong>Importante:</strong> El proceso de inyección no modifica el diseño original, solo reemplaza el texto y actualiza los vínculos de imagen.
              </p>
            </div>
          </div>
        );
      case 'edicion':
        return (
          <div className="space-y-6" data-testid="manual-edicion">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <Cloud className="text-indigo-600" /> Trabajar una página de la edición
            </h3>
            <p className="text-gray-600 leading-relaxed">
              En la unidad compartida hay una carpeta por edición (<code className="bg-gray-100 px-1 rounded">JUEVES_2026-12-03</code>, la fecha puede ir con guiones o guiones bajos) y dentro una carpeta por página (<code className="bg-gray-100 px-1 rounded">07. ES NOTICIA</code>).
              Con ellas no tienes que buscar la plantilla ni elegir dónde guardar: la app lo hace por ti. <strong>La página vive en el servidor de la app</strong>: lo que escribe cualquiera (textos, fotos y ajustes) queda guardado solo y se ve igual desde cualquier equipo.
            </p>
            <div className="bg-indigo-50 border-l-4 border-indigo-500 p-4 rounded-r-lg">
              <h4 className="font-bold text-indigo-900 mb-2">Paso a paso</h4>
              <ol className="list-decimal list-inside space-y-2 text-indigo-800 text-sm">
                <li>Inicia sesión con Google. La pantalla de carga muestra arriba <strong>Abrir plantilla</strong> (Google Drive, archivo local, conversión a .designcraft y demo) y debajo <strong>Elige la edición y la página</strong>.</li>
                <li>Elige la <strong>edición</strong> en el calendario (los días con carpeta están resaltados; por defecto, la próxima, o pulsa «Próxima edición») y pulsa tu <strong>página</strong>: cada una indica su estado: <em>sin empezar</em>, <em>en edición · quién</em>, <em>enviada hh:mm</em> o <em>cambios sin enviar</em>, y la marca <em>con aviso</em> si el maquetador dejó su plantilla. Crucigrama, clasificados y la portada falsa paga salen en gris, «fuera de la app».</li>
                <li>Si el maquetador ya dejó la maquetación en la carpeta (un archivo <code>.designcraft</code> que no termina en <code>_final</code>), se abre sola y la página queda marcada «con aviso». Si hay varias, se usa la más reciente.</li>
                <li>Si no hay maquetación, <strong>la primera persona</strong> que abre la página elige una plantilla en la galería; esa elección queda guardada y quien abra la página después ya no tiene que elegir. Los archivos <code>…_final</code> son solo la salida: nunca se abren como plantilla.</li>
                <li>El <strong>folio</strong> (número de página, sección y fecha) se rellena solo con el nombre de las carpetas.</li>
                <li>Escribe y ajusta como siempre: <strong>se guarda solo</strong> (arriba verás <em>Guardando…</em> y <em>Guardado ✓</em>). Cuando termines, pulsa <strong>Enviar a diagramación</strong>: sube a la carpeta de la página, sin pedirte destino, <code>07_ES_NOTICIA_final.idml</code>, <code>07_ES_NOTICIA_final.designcraft</code> y las fotos, con todo lo que hay en el servidor (también las notas de tus compañeros), y marca la página como enviada. Puedes seguir corrigiendo: el planillo mostrará «cambios sin enviar». Si hay notas con el ajuste desactualizado se te avisa antes, igual que siempre.</li>
              </ol>
            </div>
            <div className="p-4 border-2 border-green-100 rounded-xl bg-white space-y-2" data-testid="manual-guardado-automatico">
              <h4 className="font-bold text-gray-900">Guardado automático y trabajo en equipo</h4>
              <p className="text-xs text-gray-600 leading-relaxed">
                Cada nota se guarda sola unos segundos después de que dejas de escribir. El indicador de la barra dice <strong>Guardado ✓</strong>, <strong>Guardando…</strong> o
                <strong> Sin conexión: se guardará al volver</strong> (lo pendiente queda en tu navegador y se envía al reconectar). Las fotos que asignas también se suben al servidor y vuelven al abrir la página.
              </p>
              <p className="text-xs text-gray-600 leading-relaxed">
                Varias personas pueden trabajar la misma página a la vez, cada una en <strong>notas distintas</strong>. Cuando alguien tiene una nota abierta, a los demás les sale
                <strong> «En uso por …»</strong>: la ven en solo lectura y su texto se actualiza cada pocos segundos. La nota se libera al salir de ella (o a los pocos minutos si la pestaña se queda sin actividad).
                Si aun así dos personas guardan la misma nota a la vez, la app conserva tu texto y te deja elegir entre <strong>Quedarme con el mío</strong> y <strong>Usar el suyo</strong>.
              </p>
              <p className="text-xs text-gray-600 leading-relaxed">
                Si tenías un borrador de esta página guardado en tu navegador de antes y el servidor no tenía nada, se sube una sola vez y la app te avisa.
              </p>
            </div>
            <div className="p-4 border-2 border-amber-100 rounded-xl bg-white space-y-2">
              <h4 className="font-bold text-gray-900">Si el maquetador cambia la página mientras escribes</h4>
              <p className="text-xs text-gray-600 leading-relaxed">
                La app revisa la carpeta cuando vuelves a la pestaña y cada pocos minutos; también puedes pulsar <strong>Revisar maquetación</strong>.
                Si hay una versión más nueva aparece el aviso <strong>Actualizar maquetación</strong>. Al aceptar se carga la nueva maquetación y se conservan tu texto y tus fotos (por etiqueta) y tus ajustes.
                Un informe te dice qué etiquetas ya no existen (su texto no se pierde: sigue en el editor de texto, pero no sale en la página), qué marcos cambiaron de tamaño (su ajuste queda obsoleto: vuelve a pulsar Ajustar) y qué marcos son nuevos.
              </p>
            </div>
            <div className="flex items-start gap-3 bg-amber-50 p-4 rounded-lg text-amber-800 text-sm">
              <Info className="shrink-0" size={18} />
              <p>Las opciones de siempre (galería de plantillas, archivo local) siguen en la misma pantalla para quien no use las carpetas de edición; esos flujos sueltos se guardan solo en tu navegador, como antes.</p>
            </div>
          </div>
        );
      case 'maquetador':
        return (
          <div className="space-y-6" data-testid="manual-maquetador">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <LayoutTemplate className="text-fuchsia-600" /> Modo maquetador
            </h3>
            <p className="text-gray-600 leading-relaxed">
              Solo lo ven los usuarios con rol <strong>maquetador</strong> (o administrador), que asigna un admin en la pantalla <strong>Usuarios</strong>: en el planillo, cada página lleva un botón
              <strong> Maquetar</strong> junto a la fila. Sirve para colocar los avisos y reacomodar los marcos de noticias sin salir de la app. Los redactores no necesitan hacer nada:
              reciben el cambio con <strong>Actualizar maquetación</strong> y conservan sus textos, que están guardados en el servidor.
            </p>
            <div className="bg-fuchsia-50 border-l-4 border-fuchsia-500 p-4 rounded-r-lg">
              <h4 className="font-bold text-fuchsia-900 mb-2">Paso a paso</h4>
              <ol className="list-decimal list-inside space-y-2 text-fuchsia-900 text-sm">
                <li>Deja los avisos en la carpeta de la página (<code>07. ES NOTICIA</code>) como PDF, JPG o PNG cuyo nombre empiece por <code>AVISO</code> (<code>AVISO_FERRETERIA.pdf</code>). El planillo marca la página con <strong>«N avisos por colocar»</strong> hasta que los coloques.</li>
                <li>Pulsa <strong>Maquetar</strong>. La base es la plantilla de la página (la registrada o la de la carpeta); si aún no tiene, eliges una de la galería.</li>
                <li>En el panel de la derecha, cada aviso muestra su miniatura, su medida original y una <strong>propuesta</strong> («3 col × 15 cm»). Pulsa <strong>Colocar</strong>: el ancho se encaja en las <strong>6 columnas comerciales</strong>, el alto sigue la proporción y se redondea a la retícula de 12 pt, y el aviso queda <strong>al pie, del lado exterior</strong> (derecha en página impar, izquierda en par). El siguiente se apila hacia el interior en la misma franja o, si no cabe, encima. Si el aviso cambia de tamaño más de un 5 % se avisa («el aviso se reduce un 8 %»). Puedes cambiar sus columnas en el desplegable.</li>
                <li>Los marcos de texto y foto que el aviso tapa <strong>se acortan solos</strong> hasta el aviso (menos un medianil), en la retícula; las fotos se reencuadran. Si un marco quedaría con menos de 3 líneas o se tapa entero, no se toca y sale en <strong>Por revisar</strong> («Revisar: el aviso tapa TEXTO2»): decídelo tú.</li>
                <li><strong>Mover y redimensionar</strong>: arrastra cualquier marco o aviso; al seleccionarlo salen tiradores en las esquinas y los lados. Al soltar, los bordes verticales se pegan a las columnas y los horizontales a la retícula; mantén <strong>Alt</strong> para soltar sin ajuste. Las <strong>Guías</strong> muestran las columnas comerciales y la retícula.</li>
                <li><strong>Deshacer / Rehacer</strong> (Ctrl+Z, Ctrl+Y) recorren los cambios de la sesión. <strong>Recolocar automático</strong> vuelve a la propuesta de la app; el icono de la papelera quita un aviso (lo que acortó vuelve a su tamaño).</li>
                <li>La vista se actualiza con el render real tras cada cambio y muestra cuánto texto de los redactores ya no cabe («TEXTO1: sobran 4 líneas»), con lo que ellos escribieron hasta ese momento.</li>
                <li><strong>Guardar maquetación</strong> (pide confirmación si quedan «por revisar») sube <code>07_ES_NOTICIA.designcraft</code> a la carpeta, sustituyendo la anterior, con los avisos incrustados, y marca la página «con aviso».</li>
              </ol>
            </div>
            <div className="flex items-start gap-3 bg-amber-50 p-4 rounded-lg text-amber-800 text-sm">
              <Info className="shrink-0" size={18} />
              <p>Fuera de alcance: crear o borrar marcos de noticias y los avisos de página completa (<strong>POR PAGA</strong>), que siguen haciéndose fuera de la app.</p>
            </div>
          </div>
        );
      case 'usuarios':
        return (
          <div className="space-y-6" data-testid="manual-usuarios">
            <h3 className="text-xl font-bold text-gray-900 flex items-center gap-2">
              <Users className="text-indigo-600" /> Usuarios y roles
            </h3>
            <p className="text-gray-600 leading-relaxed">
              El acceso se gestiona desde la propia app y <strong>solo entra quien un administrador dio de alta</strong>. Si alguien inicia sesión con Google con un correo que no está en la lista
              verá «No tienes acceso a la redacción» con los correos de los administradores, y no se crea ninguna cuenta. Únicas excepciones: los correos de administrador de arranque
              (<code>ADMIN_EMAILS</code>) y, si se configuró, los dominios de confianza (<code>ALLOWED_EMAIL_DOMAINS</code>, entran como <strong>redactor</strong>).
            </p>
            <div className="bg-indigo-50 border-l-4 border-indigo-500 p-4 rounded-r-lg">
              <h4 className="font-bold text-indigo-900 mb-2">Roles (cada uno incluye los anteriores)</h4>
              <ul className="list-disc list-inside space-y-1 text-indigo-900 text-sm">
                <li><strong>Redactor</strong>: abre su página, escribe, ajusta y envía.</li>
                <li><strong>Maquetador</strong>: además ve el botón <em>Maquetar</em> (avisos y marcos).</li>
                <li><strong>Administrador</strong>: además ve <em>Usuarios</em> en la cabecera.</li>
              </ul>
            </div>
            <div className="bg-gray-50 border border-gray-200 p-4 rounded-lg">
              <h4 className="font-bold text-gray-900 mb-2">Si eres administrador</h4>
              <ol className="list-decimal list-inside space-y-2 text-gray-700 text-sm">
                <li>Pulsa <strong>Usuarios</strong> en la cabecera.</li>
                <li><strong>Añadir usuarios</strong>: pega los correos (uno por línea, o separados por coma o punto y coma), elige el rol (<em>redactor</em>, <em>maquetador</em> o <em>admin</em>) y, si quieres, las secciones.
                  Al confirmar verás cuántos se crearon, cuáles ya existían y cuáles no eran correos válidos. Entran directamente, sin aprobación.</li>
                <li><strong>Quitar</strong>: quien aún no ha entrado («aún no ha entrado») se puede quitar, por ejemplo si escribiste mal el correo. A quien ya entró no se le borra: se le desactiva.</li>
                <li><strong>Pendientes</strong>: solo quedan las solicitudes anteriores a este sistema; apruébalas eligiendo el rol. Ya no se crean pendientes nuevos.</li>
                <li><strong>Activos</strong>: cambia el rol en el desplegable o <em>Desactivar</em>. <strong>Desactivados</strong>: <em>Reactivar</em>. Los cambios valen al instante.</li>
                <li><strong>Secciones</strong> (opcional): escribe las secciones de cada persona separadas por comas (<code>Deportes, Política</code>). En el planillo sus páginas salen primero y resaltadas como «tu sección»; las demás siguen visibles.</li>
                <li><strong>Registro de cambios</strong>: quién cambió qué y cuándo, incluidas las altas y las bajas.</li>
                <li>No puedes quitarte el rol de administrador ni desactivarte, y siempre debe quedar al menos un administrador activo.</li>
              </ol>
            </div>
            <div className="flex items-start gap-3 bg-amber-50 p-4 rounded-lg text-amber-800 text-sm">
              <Info className="shrink-0" size={18} />
              <p>Si no tienes acceso, estás pendiente o te desactivaron, pulsa <strong>Volver a comprobar</strong> cuando un administrador te avise: no hace falta cerrar sesión. Si entraste con una cuenta equivocada, usa <strong>Cerrar sesión / Entrar con otra cuenta</strong>.</p>
              <p className="mt-2">Puesta en marcha (quien instala la app): basta con <code>ADMIN_EMAILS</code> en Coolify; el resto de cuentas se dan de alta desde esta pantalla. <code>ALLOWED_EMAILS</code> y <code>MAQUETADOR_EMAILS</code> son opcionales y solo sirven para la importación inicial.</p>
            </div>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="bg-white w-full max-w-5xl h-[85vh] rounded-2xl shadow-2xl flex overflow-hidden border border-gray-200 animate-in fade-in zoom-in duration-200">
        {/* Sidebar del Manual */}
        <aside className="w-72 bg-gray-50 border-r border-gray-200 flex flex-col">
          <div className="p-6">
            <div className="flex items-center gap-2 text-indigo-600 mb-1">
              <BookOpen size={20} />
              <span className="font-black text-xs uppercase tracking-widest">Guía de Usuario</span>
            </div>
            <h2 className="text-xl font-bold text-gray-900">Ayuda IDML</h2>
          </div>
          
          <nav className="flex-1 px-3 space-y-1">
            {sections.map((section) => (
              <button
                key={section.id}
                onClick={() => setActiveSection(section.id as Section)}
                className={`w-full flex items-center justify-between px-4 py-3 rounded-xl text-sm font-bold transition-all ${
                  activeSection === section.id 
                    ? 'bg-white text-indigo-600 shadow-md ring-1 ring-black/5' 
                    : 'text-gray-500 hover:bg-gray-100'
                }`}
              >
                <div className="flex items-center gap-3">
                  {section.icon}
                  {section.title}
                </div>
                {activeSection === section.id && <ChevronRight size={16} />}
              </button>
            ))}
          </nav>

          <div className="p-6 border-t border-gray-200 bg-white/50">
            <p className="text-[10px] text-gray-400 font-bold uppercase tracking-wider mb-2 text-center">Soporte Técnico</p>
            <div className="text-center text-[11px] text-gray-500 leading-relaxed font-medium">
              Desarrollado para redactores y diagramadores del diario.
            </div>
          </div>
        </aside>

        {/* Contenido Principal */}
        <main className="flex-1 flex flex-col min-w-0 bg-white">
          <div className="flex items-center justify-between p-4 border-b">
            <div className="px-2">
              <span className="text-xs font-bold text-gray-400 uppercase tracking-widest">Sección actual</span>
              <p className="text-sm font-black text-gray-900">
                {sections.find(s => s.id === activeSection)?.title}
              </p>
            </div>
            <button 
              onClick={onClose}
              className="p-2 hover:bg-gray-100 rounded-full text-gray-400 hover:text-gray-900 transition-colors"
            >
              <X size={24} />
            </button>
          </div>
          
          <div className="flex-1 overflow-y-auto p-10">
            <div className="max-w-2xl mx-auto">
              {renderContent()}
            </div>
          </div>

          <footer className="p-6 border-t bg-gray-50 flex justify-between items-center shrink-0">
            <p className="text-xs text-gray-500 font-medium">© 2025 IDML Injector Pro - Guía Rápida</p>
            <button 
              onClick={onClose}
              className="px-6 py-2 bg-indigo-600 text-white rounded-xl font-bold text-sm shadow-md hover:bg-indigo-700 transition-all active:scale-95"
            >
              Entendido, volver al trabajo
            </button>
          </footer>
        </main>
      </div>
    </div>
  );
};
