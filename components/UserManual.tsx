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
  AlertCircle
} from 'lucide-react';

interface UserManualProps {
  isOpen: boolean;
  onClose: () => void;
}

type Section = 'preparacion' | 'editor' | 'imagenes' | 'preview' | 'exportacion';

export const UserManual: React.FC<UserManualProps> = ({ isOpen, onClose }) => {
  const [activeSection, setActiveSection] = useState<Section>('preparacion');

  if (!isOpen) return null;

  const sections = [
    { id: 'preparacion', title: '1. Preparación InDesign', icon: <Tag size={18} /> },
    { id: 'editor', title: '2. Editor Batch (##)', icon: <Zap size={18} /> },
    { id: 'imagenes', title: '3. Manejo de Imágenes', icon: <ImageIcon size={18} /> },
    { id: 'preview', title: '4. Previsualización', icon: <Eye size={18} /> },
    { id: 'exportacion', title: '5. Exportación y Drive', icon: <Download size={18} /> },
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
                  <span>En <strong>Escribir en la página</strong>, <strong>Ajustar</strong> trabaja <em>por marco</em> y en los dos sentidos, ajustando el <em>tracking</em> de unos pocos párrafos (1 a 3) sin IA y sin cambiar el texto, el cuerpo, la escala ni el espaciado entre palabras. <strong>Por exceso</strong> (sobra texto): aprieta el tracking para recuperar líneas y quitar los huecos al pie de columna. <strong>Por defecto</strong> (falta texto): lo abre para que el texto llegue hasta el pie de la última columna, con todas las columnas parejas. Solo se aplica si mejora (menos huecos, menos sobrante o menos vacío al pie, sin empeorar nada); la tolerancia es ±10 milésimas de em (se puede ampliar hasta ±20 con la etiqueta de documento <code>CUADRAR_TRACKING</code> en la plantilla). Si no alcanza, aplica lo que mejore y avisa: <strong>sobran ~N líneas: corta texto</strong> o <strong>faltan ~N líneas: añade texto</strong>.</span>
                </div>
                <div className="flex items-center gap-2 text-sm text-gray-700">
                  <CheckCircle2 className="text-green-500" size={16} />
                  <span>El botón <strong>Ajustar</strong> aparece junto a la etiqueta de cada marco de texto de cuerpo (también de una columna) solo cuando el marco lo necesita (sobra texto, falta texto, tiene huecos al pie de columna, o el texto cabe pero deja 1 a 3 líneas libres al pie de la última columna) y aún no está ajustado; no sale en títulos, leyendas, créditos ni folios. Con <strong>Etiquetas</strong> apagado se oculta como el resto de indicadores, salvo en el marco seleccionado. También está en la cabecera de la galera de la nota, junto a <strong>Deshacer ajuste</strong>. No lo confundas con <strong>Reescribir con IA</strong> (también en la barra del marco y en la galera), que reescribe el texto con IA para acortarlo o alargarlo; <strong>Ajustar</strong> nunca cambia el texto. El ajuste vale solo para ese texto: si lo editas se descarta, y se imprime igual que se ve: va dentro del IDML exportado.</span>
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
                  Sube el IDML y las imágenes directamente a la carpeta compartida en Google Drive. Registra automáticamente quién hizo el cambio.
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
