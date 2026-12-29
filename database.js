// ==========================================
// DATABASE.JS - Conexión con Supabase
// REG Marketing S.A.S - Sistema de Producción
// ==========================================

const SUPABASE_URL = 'https://nfjbgxnbmsracwalgowm.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5mamJneG5ibXNyYWN3YWxnb3dtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzIxMzk0NDMsImV4cCI6MjA4NzcxNTQ0M30.yQfEhlzP7aaZ2rOA_UOP8lK9MzCDL-yKrd36EZLSm1A';

// Importar Supabase desde CDN
const { createClient } = supabase;
const supabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ==========================================
// TALLAS DE NIÑO (4 a 16)
// Se guardan dentro de la columna "requerimientos" (que ya existe en Supabase)
// bajo la clave oculta "_tallasNino". Al leer la orden se separan otra vez,
// así el resto de la app ve "requerimientos" igual que siempre.
// Prefijos: PTN = Pantaloneta, PJN = Pijama, SDN = Sudadera/Jogger,
//           CHN = Chaqueta, PN = Pantalón/Jeans, TPN = Top niña
// ==========================================
const PREFIJOS_TALLAS_NINO = ['PTN', 'PJN', 'SDN', 'CHN', 'PN', 'TPN'];
const CLAVE_TALLAS_NINO = '_tallasNino';
// El taller que hace la orden ('interno' o 'externo') también va dentro de "requerimientos",
// bajo "_taller". Así no hace falta crear columnas nuevas en la base.
const CLAVE_TALLER = '_taller';
const TALLERES = ['interno', 'externo'];

function esTallaNino(clave) {
    return PREFIJOS_TALLAS_NINO.some(p => clave.startsWith(p + '-'));
}

// Junta los requerimientos normales con las tallas de niño (solo las que tienen cantidad)
function requerimientosParaBD(orden) {
    const req = { ...(orden.requerimientos || {}) };
    delete req[CLAVE_TALLAS_NINO];
    delete req[CLAVE_TALLER];
    if (TALLERES.includes(orden.taller)) req[CLAVE_TALLER] = orden.taller;
    const nino = {};
    Object.entries(orden.tallas || {}).forEach(([clave, cantidad]) => {
        const n = parseInt(cantidad) || 0;
        if (esTallaNino(clave) && n > 0) nino[clave] = n;
    });
    if (Object.keys(nino).length > 0) req[CLAVE_TALLAS_NINO] = nino;
    return req;
}

// Separa las tallas de niño de los requerimientos al leer de la BD
function separarTallasNino(requerimientosBD) {
    const req = { ...(requerimientosBD || {}) };
    const nino = {};
    Object.entries(req[CLAVE_TALLAS_NINO] || {}).forEach(([clave, cantidad]) => {
        if (esTallaNino(clave)) nino[clave] = parseInt(cantidad) || 0;
    });
    delete req[CLAVE_TALLAS_NINO];
    const taller = TALLERES.includes(req[CLAVE_TALLER]) ? req[CLAVE_TALLER] : '';
    delete req[CLAVE_TALLER];
    return { requerimientos: req, tallasNino: nino, taller };
}

// ==========================================
// FUNCIONES PARA ÓRDENES
// ==========================================

/**
 * Obtener todas las órdenes activas
 */
async function obtenerOrdenes() {
    try {
        const { data, error } = await supabaseClient
            .from('ordenes')
            .select('*')
            .eq('estado_general', 'activa')
            .order('fecha_creacion', { ascending: false });
        
        if (error) throw error;
        
        // Convertir formato de base de datos a formato del sistema
        return data.map(convertirOrdenDesdeBD);
    } catch (error) {
        console.error('Error al obtener órdenes:', error);
        return [];
    }
}

/**
 * Igual que obtenerOrdenes, pero devuelve null si falla la conexión (en vez de una lista vacía),
 * para que las pantallas puedan distinguir "no hay órdenes" de "no hay internet".
 */
async function obtenerOrdenesONull() {
    try {
        const { data, error } = await supabaseClient
            .from('ordenes')
            .select('*')
            .eq('estado_general', 'activa')
            .order('fecha_creacion', { ascending: false });
        if (error) throw error;
        return data.map(convertirOrdenDesdeBD);
    } catch (error) {
        console.error('Error al obtener órdenes:', error);
        return null;
    }
}

/**
 * Trae una sola orden (activa o completada) directamente de la base, sin depender del navegador.
 */
async function obtenerOrden(numeroOrden) {
    try {
        const { data, error } = await supabaseClient
            .from('ordenes')
            .select('*')
            .eq('numero_orden', numeroOrden)
            .limit(1);
        if (error) throw error;
        return data && data.length ? convertirOrdenDesdeBD(data[0]) : null;
    } catch (error) {
        console.error('Error al obtener la orden:', error);
        return undefined; // undefined = no se pudo consultar; null = no existe
    }
}

// Columnas de estado y progreso de cada área (las mismas que ya usa la base)
const COLUMNA_ESTADO = { corteLaser: 'estado_corte_laser', controlCalidad: 'estado_control_calidad', dtf: 'estado_dtf', estampado: 'estado_estampado' };
const COLUMNA_PROGRESO = { corteLaser: 'progreso_corte_laser', controlCalidad: 'progreso_control_calidad', dtf: 'progreso_dtf', estampado: 'progreso_estampado' };
const colEstado = (area) => COLUMNA_ESTADO[area] || `estado_${area}`;
const colProgreso = (area) => COLUMNA_PROGRESO[area] || `progreso_${area}`;

/**
 * Suma unidades al progreso de un área. Lee el progreso MÁS RECIENTE de la base justo antes de guardar,
 * así dos tablets que registran avance al tiempo no se borran el trabajo entre sí.
 * incrementos: { 'M': 5, 'L': 2 }  o  { total: 10 }  para productos sin tallas.
 * Si el área estaba pendiente, la pasa a "en-proceso" en la misma escritura.
 * topes (opcional): { 'M': 20 } para que el avance nunca pase de lo pedido.
 */
async function registrarAvance(numeroOrden, area, incrementos, topes = {}) {
    try {
        const cp = colProgreso(area), ce = colEstado(area);
        const { data, error } = await supabaseClient
            .from('ordenes')
            .select(`${cp},${ce}`)
            .eq('numero_orden', numeroOrden)
            .limit(1);
        if (error) throw error;
        if (!data || !data.length) throw new Error('La orden ya no existe');
        const progreso = { ...(data[0][cp] || {}) };
        Object.entries(incrementos).forEach(([clave, n]) => {
            let nuevo = (parseInt(progreso[clave]) || 0) + (parseInt(n) || 0);
            if (topes[clave] !== undefined) nuevo = Math.min(nuevo, topes[clave]);
            progreso[clave] = Math.max(0, nuevo);
        });
        const cambios = { [cp]: progreso };
        const estadoActual = data[0][ce];
        if (!estadoActual || estadoActual === 'pendiente') cambios[ce] = 'en-proceso';
        const { error: errorUpdate } = await supabaseClient
            .from('ordenes')
            .update(cambios)
            .eq('numero_orden', numeroOrden);
        if (errorUpdate) throw errorUpdate;
        return { success: true, progreso, estado: cambios[ce] || estadoActual };
    } catch (error) {
        console.error('❌ Error al registrar avance:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Marca un área como completada y guarda su progreso en UNA sola escritura
 * (antes eran dos y, si fallaba una, la orden quedaba a medias).
 */
async function completarArea(numeroOrden, area, progreso) {
    try {
        const { error } = await supabaseClient
            .from('ordenes')
            .update({ [colEstado(area)]: 'completado', [colProgreso(area)]: progreso })
            .eq('numero_orden', numeroOrden);
        if (error) throw error;
        return { success: true };
    } catch (error) {
        console.error('❌ Error al completar el área:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Crear nueva orden
 */
async function crearOrden(orden) {
    try {
        const ordenBD = convertirOrdenParaBD(orden);
        
        const { data, error } = await supabaseClient
            .from('ordenes')
            .insert([ordenBD])
            .select();
        
        if (error) throw error;
        
        console.log('✅ Orden creada en Supabase:', data[0].numero_orden);
        return { success: true, data: data[0] };
    } catch (error) {
        console.error('❌ Error al crear orden:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Actualizar orden existente
 */
async function actualizarOrden(numeroOrden, orden) {
    try {
        // Convertir orden a formato de BD
        const ordenBD = convertirOrdenParaBD(orden);
        
        const { data, error } = await supabaseClient
            .from('ordenes')
            .update(ordenBD)
            .eq('numero_orden', numeroOrden)
            .select();
        
        if (error) throw error;
        
        console.log('✅ Orden actualizada:', numeroOrden);
        return { success: true, data: data[0] };
    } catch (error) {
        console.error('❌ Error al actualizar orden:', error);
        return { success: false, error: error.message };
    }
}


/**
 * Actualizar estado de un área específica
 */
async function actualizarEstadoArea(numeroOrden, area, nuevoEstado) {
    try {
        const mapaColumnas = {
            'corteLaser': 'estado_corte_laser',
            'controlCalidad': 'estado_control_calidad',
            'dtf': 'estado_dtf',
            'estampado': 'estado_estampado'
        };
        const campo = mapaColumnas[area] || `estado_${area}`;
        
        const { data, error } = await supabaseClient
            .from('ordenes')
            .update({ [campo]: nuevoEstado })
            .eq('numero_orden', numeroOrden)
            .select();
        
        if (error) throw error;
        
        console.log('✅ Estado actualizado:', numeroOrden, area, '→', nuevoEstado);
        return { success: true, data: data[0] };
    } catch (error) {
        console.error('❌ Error al actualizar estado:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Actualizar progreso de un área (por talla)
 */
async function actualizarProgresoArea(numeroOrden, area, progreso) {
    try {
        const mapaColumnas = {
            'corteLaser': 'progreso_corte_laser',
            'controlCalidad': 'progreso_control_calidad',
            'dtf': 'progreso_dtf',
            'estampado': 'progreso_estampado'
        };
        const campo = mapaColumnas[area] || `progreso_${area}`;
        
        const { data, error } = await supabaseClient
            .from('ordenes')
            .update({ [campo]: progreso })
            .eq('numero_orden', numeroOrden)
            .select();
        
        if (error) throw error;
        
        console.log('✅ Progreso actualizado:', numeroOrden, area);
        return { success: true, data: data[0] };
    } catch (error) {
        console.error('❌ Error al actualizar progreso:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Eliminar orden
 */
async function eliminarOrden(numeroOrden) {
    try {
        const { error } = await supabaseClient
            .from('ordenes')
            .delete()
            .eq('numero_orden', numeroOrden);
        
        if (error) throw error;
        
        console.log('✅ Orden eliminada:', numeroOrden);
        return { success: true };
    } catch (error) {
        console.error('❌ Error al eliminar orden:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Mover orden al historial
 */
async function moverAHistorial(orden) {
    try {
        // 1. Guardar en historial (si un intento anterior ya lo guardó, no se duplica)
        const totalPrendas = Object.values(orden.tallas || {}).reduce((sum, val) => sum + (parseInt(val) || 0), 0);
        const { data: yaEsta } = await supabaseClient
            .from('historial_ordenes')
            .select('id')
            .eq('numero_orden', orden.numeroOrden)
            .limit(1);

        const { error: errorHistorial } = yaEsta && yaEsta.length ? { error: null } : await supabaseClient
            .from('historial_ordenes')
            .insert([{
                numero_orden: orden.numeroOrden,
                cliente: orden.cliente,
                tipo_prenda: orden.tipoPrenda,
                total_prendas: totalPrendas,
                fecha_pedido: orden.fechaPedido,
                fecha_entrega: orden.fechaEntrega,
                fecha_completado: new Date().toISOString(),
                datos_completos: orden
            }]);
        
        if (errorHistorial) throw errorHistorial;
        
        // 2. Actualizar estado en órdenes
        const { error: errorUpdate } = await supabaseClient
            .from('ordenes')
            .update({
                estado_general: 'completada',
                fecha_completado: new Date().toISOString()
            })
            .eq('numero_orden', orden.numeroOrden);
        
        if (errorUpdate) throw errorUpdate;
        
        console.log('✅ Orden movida al historial:', orden.numeroOrden);
        return { success: true };
    } catch (error) {
        console.error('❌ Error al mover al historial:', error);
        return { success: false, error: error.message };
    }
    
}

/**
 * Obtener historial de órdenes
 */
async function obtenerHistorial() {
    try {
        const { data, error } = await supabaseClient
            .from('historial_ordenes')
            .select('*')
            .order('fecha_completado', { ascending: false });
        
        if (error) throw error;
        
        return data;
    } catch (error) {
        console.error('Error al obtener historial:', error);
        return [];
    }
}

// ==========================================
// FUNCIONES DE CONVERSIÓN
// ==========================================

/**
 * Convertir orden del formato del sistema al formato de BD
 */
function convertirOrdenParaBD(orden) {
    return {
        numero_orden: orden.numeroOrden,
        cliente: orden.cliente,
        fecha_pedido: orden.fechaPedido,
        fecha_entrega: orden.fechaEntrega,
        arte: orden.arte,
        impresora: orden.impresora,
        tipo_prenda: orden.tipoPrenda,
        tipo_prenda_valor: orden.tipoPrenda,
        tela: orden.tela,
        cuello: orden.cuello,
        color_cuello: orden.colorCuello,
        marquilla: orden.marquilla,
        descripcion_pedido: orden.descripcionPedido,
        ancho: orden.ancho,
        molde: orden.molde,
        ancho_bies: orden.anchoBies,
        dobladillo: orden.dobladillo,
        requerimientos: requerimientosParaBD(orden), // incluye tallas de niño
        observaciones: orden.observaciones,
        imagen_diseno: orden.imagenDiseno,
        cantidad_total: orden.cantidadTotal || 0,
        
        // Tallas infantiles
                // Tallas infantiles
        talla_2t: (orden.tallas && orden.tallas['2T']) || 0,
        talla_3t: (orden.tallas && orden.tallas['3T']) || 0,
        talla_4t: (orden.tallas && orden.tallas['4T']) || 0,
        talla_5t: (orden.tallas && orden.tallas['5T']) || 0,
        talla_2: (orden.tallas && orden.tallas['2']) || 0,
        talla_4: (orden.tallas && orden.tallas['4']) || 0,
        talla_6: (orden.tallas && orden.tallas['6']) || 0,
        talla_8: (orden.tallas && orden.tallas['8']) || 0,
        talla_10: (orden.tallas && orden.tallas['10']) || 0,
        talla_12: (orden.tallas && orden.tallas['12']) || 0,
        talla_14: (orden.tallas && orden.tallas['14']) || 0,
        talla_16: (orden.tallas && orden.tallas['16']) || 0,

        // Tallas adulto
        talla_xs: (orden.tallas && orden.tallas['XS']) || 0,
        talla_s: (orden.tallas && orden.tallas['S']) || 0,
        talla_m: (orden.tallas && orden.tallas['M']) || 0,
        talla_l: (orden.tallas && orden.tallas['L']) || 0,
        talla_xl: (orden.tallas && orden.tallas['XL']) || 0,
        talla_2xl: (orden.tallas && orden.tallas['2XL']) || 0,
        talla_3xl: (orden.tallas && orden.tallas['3XL']) || 0,
        talla_4xl: (orden.tallas && orden.tallas['4XL']) || 0,

        // Tallas de Pantalón Mujer
        talla_pantalon_mujer_4: (orden.tallas && orden.tallas['PM-4']) || 0,
        talla_pantalon_mujer_6: (orden.tallas && orden.tallas['PM-6']) || 0,
        talla_pantalon_mujer_8: (orden.tallas && orden.tallas['PM-8']) || 0,
        talla_pantalon_mujer_10: (orden.tallas && orden.tallas['PM-10']) || 0,
        talla_pantalon_mujer_12: (orden.tallas && orden.tallas['PM-12']) || 0,
        talla_pantalon_mujer_14: (orden.tallas && orden.tallas['PM-14']) || 0,
        talla_pantalon_mujer_16: (orden.tallas && orden.tallas['PM-16']) || 0,
        talla_pantalon_mujer_18: (orden.tallas && orden.tallas['PM-18']) || 0,
        talla_pantalon_mujer_20: (orden.tallas && orden.tallas['PM-20']) || 0,
        talla_pantalon_mujer_22: (orden.tallas && orden.tallas['PM-22']) || 0,

        // Tallas de Pantalón Hombre
        talla_pantalon_hombre_26: (orden.tallas && orden.tallas['PH-26']) || 0,
        talla_pantalon_hombre_28: (orden.tallas && orden.tallas['PH-28']) || 0,
        talla_pantalon_hombre_30: (orden.tallas && orden.tallas['PH-30']) || 0,
        talla_pantalon_hombre_32: (orden.tallas && orden.tallas['PH-32']) || 0,
        talla_pantalon_hombre_34: (orden.tallas && orden.tallas['PH-34']) || 0,
        talla_pantalon_hombre_36: (orden.tallas && orden.tallas['PH-36']) || 0,
        talla_pantalon_hombre_38: (orden.tallas && orden.tallas['PH-38']) || 0,
        talla_pantalon_hombre_40: (orden.tallas && orden.tallas['PH-40']) || 0,
        talla_pantalon_hombre_42: (orden.tallas && orden.tallas['PH-42']) || 0,
        talla_pantalon_hombre_44: (orden.tallas && orden.tallas['PH-44']) || 0,

        // Tallas de Pantalonetas
        talla_pantaloneta_s: (orden.tallas && orden.tallas['PT-S']) || 0,
        talla_pantaloneta_m: (orden.tallas && orden.tallas['PT-M']) || 0,
        talla_pantaloneta_l: (orden.tallas && orden.tallas['PT-L']) || 0,
        talla_pantaloneta_xl: (orden.tallas && orden.tallas['PT-XL']) || 0,
        talla_pantaloneta_2xl: (orden.tallas && orden.tallas['PT-2XL']) || 0,

        // Tallas de Pantalones Pijama
        talla_pijama_s: (orden.tallas && orden.tallas['PJ-S']) || 0,
        talla_pijama_m: (orden.tallas && orden.tallas['PJ-M']) || 0,
        talla_pijama_l: (orden.tallas && orden.tallas['PJ-L']) || 0,
        talla_pijama_xl: (orden.tallas && orden.tallas['PJ-XL']) || 0,

        // Tallas de Sudaderas/Joggers
        talla_sudadera_s: (orden.tallas && orden.tallas['SD-S']) || 0,
        talla_sudadera_m: (orden.tallas && orden.tallas['SD-M']) || 0,
        talla_sudadera_l: (orden.tallas && orden.tallas['SD-L']) || 0,
        talla_sudadera_xl: (orden.tallas && orden.tallas['SD-XL']) || 0,

        // Tallas de Chaquetas
        talla_chaqueta_xs: (orden.tallas && orden.tallas['CH-XS']) || 0,
        talla_chaqueta_s: (orden.tallas && orden.tallas['CH-S']) || 0,
        talla_chaqueta_m: (orden.tallas && orden.tallas['CH-M']) || 0,
        talla_chaqueta_l: (orden.tallas && orden.tallas['CH-L']) || 0,
        talla_chaqueta_xl: (orden.tallas && orden.tallas['CH-XL']) || 0,
        talla_chaqueta_2xl: (orden.tallas && orden.tallas['CH-2XL']) || 0,
        talla_chaqueta_3xl: (orden.tallas && orden.tallas['CH-3XL']) || 0,

        // Tallas Dama
        talla_dama_xs: (orden.tallas && orden.tallas['DA-XS']) || 0,
        talla_dama_s: (orden.tallas && orden.tallas['DA-S']) || 0,
        talla_dama_m: (orden.tallas && orden.tallas['DA-M']) || 0,
        talla_dama_l: (orden.tallas && orden.tallas['DA-L']) || 0,
        talla_dama_xl: (orden.tallas && orden.tallas['DA-XL']) || 0,
        talla_dama_2xl: (orden.tallas && orden.tallas['DA-2XL']) || 0,


        imagen_manga_derecha:   orden.imagenMangaDerecha   || null,
        imagen_manga_izquierda: orden.imagenMangaIzquierda || null,
        imagen_frente:          orden.imagenFrente          || null,
        imagen_espalda:         orden.imagenEspalda         || null,
        imagenes_adicionales:   orden.imagenesAdicionales   || [],
        // Estados
        estado_corte: orden.estado?.corte || 'pendiente',
        estado_confeccion: orden.estado?.confeccion || 'pendiente',
        estado_impresion: orden.estado?.impresion || 'pendiente',
        estado_sublimacion: orden.estado?.sublimacion || 'pendiente',
        estado_despacho: orden.estado?.despacho || 'pendiente',
        estado_dtf: orden.estado?.dtf || 'pendiente',
        estado_estampado: orden.estado?.estampado || 'pendiente',
        estado_corte_laser: orden.estado?.corteLaser || 'pendiente',

        progreso_corte: orden.progreso_corte || {},
        progreso_confeccion: orden.progreso_confeccion || {},
        progreso_impresion: orden.progreso_impresion || {},
        progreso_sublimacion: orden.progreso_sublimacion || {},
        progreso_despacho: orden.progreso_despacho || {},
        progreso_dtf: orden.progreso_dtf || {},
        progreso_estampado: orden.progreso_estampado || {},
        progreso_corte_laser: orden.progreso_corte_laser || {},
        paquete_id: orden.paqueteId || null,
        // Control de calidad solo se envía si la orden lo lleva, así las demás órdenes
        // se siguen guardando aunque todavía no se haya corrido AGREGAR-CONTROL-CALIDAD.sql
        ...(orden.requerimientos?.controlCalidad ? {
            estado_control_calidad: orden.estado?.controlCalidad || 'pendiente',
            progreso_control_calidad: orden.progreso_control_calidad || {},
        } : {}),
    };
}

/**
 * Convertir orden del formato de BD al formato del sistema
 */
function convertirOrdenDesdeBD(ordenBD) {
    const { requerimientos, tallasNino, taller } = separarTallasNino(ordenBD.requerimientos);
    return {
        numeroOrden: ordenBD.numero_orden,
        taller,
        cliente: ordenBD.cliente,
        fechaPedido: ordenBD.fecha_pedido,
        fechaEntrega: ordenBD.fecha_entrega,
        arte: ordenBD.arte,
        impresora: ordenBD.impresora,
        tipoPrenda: ordenBD.tipo_prenda_valor || ordenBD.tipo_prenda,
        tela: ordenBD.tela,
        cuello: ordenBD.cuello,
        colorCuello: ordenBD.color_cuello,
        marquilla: ordenBD.marquilla,
        descripcionPedido: ordenBD.descripcion_pedido,
        ancho: ordenBD.ancho,
        molde: ordenBD.molde,
        anchoBies: ordenBD.ancho_bies,
        dobladillo: ordenBD.dobladillo,
        requerimientos: requerimientos,
        observaciones: ordenBD.observaciones,
        imagenDiseno: ordenBD.imagen_diseno,
        imagenMangaDerecha:   ordenBD.imagen_manga_derecha   || null,
        imagenMangaIzquierda: ordenBD.imagen_manga_izquierda || null,
        imagenFrente:         ordenBD.imagen_frente          || null,
        imagenEspalda:        ordenBD.imagen_espalda         || null,
        imagenesAdicionales:  ordenBD.imagenes_adicionales   || [],
        cantidadTotal: ordenBD.cantidad_total,
        
        // Tallas
        tallas: {
            '2T': ordenBD.talla_2t || 0,
            '3T': ordenBD.talla_3t || 0,
            '4T': ordenBD.talla_4t || 0,
            '5T': ordenBD.talla_5t || 0,
            '2': ordenBD.talla_2 || 0,
            '4': ordenBD.talla_4 || 0,
            '6': ordenBD.talla_6 || 0,
            '8': ordenBD.talla_8 || 0,
            '10': ordenBD.talla_10 || 0,
            '12': ordenBD.talla_12 || 0,
            '14': ordenBD.talla_14 || 0,
            '16': ordenBD.talla_16 || 0,
            'XS': ordenBD.talla_xs || 0,
            'S': ordenBD.talla_s || 0,
            'M': ordenBD.talla_m || 0,
            'L': ordenBD.talla_l || 0,
            'XL': ordenBD.talla_xl || 0,
            '2XL': ordenBD.talla_2xl || 0,
            '3XL': ordenBD.talla_3xl || 0,
            '4XL': ordenBD.talla_4xl || 0,
            // Pantalón Mujer
            'PM-4': ordenBD.talla_pantalon_mujer_4 || 0,
            'PM-6': ordenBD.talla_pantalon_mujer_6 || 0,
            'PM-8': ordenBD.talla_pantalon_mujer_8 || 0,
            'PM-10': ordenBD.talla_pantalon_mujer_10 || 0,
            'PM-12': ordenBD.talla_pantalon_mujer_12 || 0,
            'PM-14': ordenBD.talla_pantalon_mujer_14 || 0,
            'PM-16': ordenBD.talla_pantalon_mujer_16 || 0,
            'PM-18': ordenBD.talla_pantalon_mujer_18 || 0,
            'PM-20': ordenBD.talla_pantalon_mujer_20 || 0,
            'PM-22': ordenBD.talla_pantalon_mujer_22 || 0,

            // Pantalón Hombre
            'PH-26': ordenBD.talla_pantalon_hombre_26 || 0,
            'PH-28': ordenBD.talla_pantalon_hombre_28 || 0,
            'PH-30': ordenBD.talla_pantalon_hombre_30 || 0,
            'PH-32': ordenBD.talla_pantalon_hombre_32 || 0,
            'PH-34': ordenBD.talla_pantalon_hombre_34 || 0,
            'PH-36': ordenBD.talla_pantalon_hombre_36 || 0,
            'PH-38': ordenBD.talla_pantalon_hombre_38 || 0,
            'PH-40': ordenBD.talla_pantalon_hombre_40 || 0,
            'PH-42': ordenBD.talla_pantalon_hombre_42 || 0,
            'PH-44': ordenBD.talla_pantalon_hombre_44 || 0,

            // Pantalonetas
            'PT-S': ordenBD.talla_pantaloneta_s || 0,
            'PT-M': ordenBD.talla_pantaloneta_m || 0,
            'PT-L': ordenBD.talla_pantaloneta_l || 0,
            'PT-XL': ordenBD.talla_pantaloneta_xl || 0,
            'PT-2XL': ordenBD.talla_pantaloneta_2xl || 0,

            // Pijamas
            'PJ-S': ordenBD.talla_pijama_s || 0,
            'PJ-M': ordenBD.talla_pijama_m || 0,
            'PJ-L': ordenBD.talla_pijama_l || 0,
            'PJ-XL': ordenBD.talla_pijama_xl || 0,

            // Sudaderas
            'SD-S': ordenBD.talla_sudadera_s || 0,
            'SD-M': ordenBD.talla_sudadera_m || 0,
            'SD-L': ordenBD.talla_sudadera_l || 0,
            'SD-XL': ordenBD.talla_sudadera_xl || 0,

            // Chaquetas
            'CH-XS': ordenBD.talla_chaqueta_xs || 0,
            'CH-S': ordenBD.talla_chaqueta_s || 0,
            'CH-M': ordenBD.talla_chaqueta_m || 0,
            'CH-L': ordenBD.talla_chaqueta_l || 0,
            'CH-XL': ordenBD.talla_chaqueta_xl || 0,
            'CH-2XL': ordenBD.talla_chaqueta_2xl || 0,
            'CH-3XL': ordenBD.talla_chaqueta_3xl || 0,

            // Dama
            'DA-XS': ordenBD.talla_dama_xs || 0,
            'DA-S': ordenBD.talla_dama_s || 0,
            'DA-M': ordenBD.talla_dama_m || 0,
            'DA-L': ordenBD.talla_dama_l || 0,
            'DA-XL': ordenBD.talla_dama_xl || 0,
            'DA-2XL': ordenBD.talla_dama_2xl || 0,

            // Niño (pantaloneta, pijama, sudadera, chaqueta, pantalón, top)
            // (también lee la columna tallas_nino si existe, por compatibilidad)
            ...Object.fromEntries(Object.entries(ordenBD.tallas_nino || {})
                .filter(([clave]) => esTallaNino(clave))
                .map(([clave, cantidad]) => [clave, parseInt(cantidad) || 0])),
            ...tallasNino,
        },

        
        
        // Estados
        estado: {
            corte: ordenBD.estado_corte,
            confeccion: ordenBD.estado_confeccion,
            impresion: ordenBD.estado_impresion,
            sublimacion: ordenBD.estado_sublimacion,
            despacho: ordenBD.estado_despacho,
            dtf: ordenBD.estado_dtf,
            estampado: ordenBD.estado_estampado,
            corteLaser: ordenBD.estado_corte_laser,
            controlCalidad: ordenBD.estado_control_calidad
        },

        progreso_corte: ordenBD.progreso_corte || {},
        progreso_confeccion: ordenBD.progreso_confeccion || {},
        progreso_impresion: ordenBD.progreso_impresion || {},
        progreso_sublimacion: ordenBD.progreso_sublimacion || {},
        progreso_despacho: ordenBD.progreso_despacho || {},
        progreso_dtf: ordenBD.progreso_dtf || {},
        progreso_estampado: ordenBD.progreso_estampado || {},
        progreso_corte_laser: ordenBD.progreso_corte_laser || {},
        progreso_control_calidad: ordenBD.progreso_control_calidad || {},
        paqueteId: ordenBD.paquete_id || null
    };
}
// ==========================================
// SINCRONIZACIÓN CON LOCALSTORAGE
// ==========================================

/**
 * Sincronizar datos locales con Supabase
 */
async function sincronizarConSupabase() {
    try {
        console.log('🔄 Sincronizando con Supabase...');
        
        // Solo bajar datos de Supabase al localStorage, nunca subir
        const ordenesActualizadas = await obtenerOrdenes();
        localStorage.setItem('ordenes', JSON.stringify(ordenesActualizadas));
        
        console.log('✅ Sincronización completada');
        return { success: true, total: ordenesActualizadas.length };
    } catch (error) {
        console.error('❌ Error en sincronización:', error);
        return { success: false, error: error.message };
    }
}

/**
 * Modo offline: guardar en localStorage como respaldo
 */
function guardarRespaldoLocal(key, data) {
    try {
        localStorage.setItem(`backup_${key}`, JSON.stringify(data));
    } catch (error) {
        console.error('Error al guardar respaldo local:', error);
    }
}

// ==========================================
// VERIFICACIÓN DE CONEXIÓN
// ==========================================

/**
 * Verificar si hay conexión con Supabase
 */
async function verificarConexion() {
    try {
        const { data, error } = await supabaseClient
            .from('ordenes')
            .select('id')
            .limit(1);
        
        if (error) throw error;
        
        console.log('✅ Conexión con Supabase: OK');
        return true;
    } catch (error) {
        console.error('❌ Error de conexión con Supabase:', error);
        return false;
    }
}

// ==========================================
// INICIALIZACIÓN
// ==========================================

// Verificar conexión al cargar
window.addEventListener('load', async () => {
    const conectado = await verificarConexion();
    
    if (conectado) {
        console.log('🌐 Sistema conectado a Supabase');
        await sincronizarConSupabase();
    } else {
        console.warn('⚠️ Sin conexión con Supabase');
        mostrarAvisoSinConexion(true);
    }
});
// Aviso fijo cuando no hay conexión. Ya no promete "guardar localmente": sin internet
// los cambios NO llegan a la base, así que se avisa claramente para no perder trabajo.
function mostrarAvisoSinConexion(mostrar) {
    let aviso = document.getElementById('avisoSinConexion');
    if (!mostrar) { if (aviso) aviso.remove(); return; }
    if (aviso) return;
    aviso = document.createElement('div');
    aviso.id = 'avisoSinConexion';
    aviso.setAttribute('role', 'alert');
    aviso.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:99999;' +
        'background:#B71C1C;color:#fff;padding:12px 18px;border-radius:12px;font:600 0.92rem Outfit,system-ui,sans-serif;' +
        'box-shadow:0 10px 30px rgba(0,0,0,.25);max-width:calc(100% - 32px);text-align:center;';
    aviso.textContent = 'Sin conexión con el servidor. Lo que hagas ahora no se guardará hasta que vuelva internet.';
    document.body.appendChild(aviso);
}
window.addEventListener('offline', () => mostrarAvisoSinConexion(true));
window.addEventListener('online', async () => {
    if (await verificarConexion()) mostrarAvisoSinConexion(false);
});

// ==========================================
// LIMPIAR HISTORIAL
// ==========================================

/**
 * Limpiar todo el historial de órdenes
 */
async function limpiarHistorial() {
    try {
        // 1. Obtener todos los registros del historial
        const { data, error: errorGet } = await supabaseClient
            .from('historial_ordenes')
            .select('id, numero_orden');
        
        if (errorGet) throw errorGet;
        if (!data || data.length === 0) return { success: true };

        // 2. Borrar órdenes completadas de la tabla ordenes
        for (const registro of data) {
            if (registro.numero_orden) {
                await supabaseClient
                    .from('ordenes')
                    .delete()
                    .eq('numero_orden', registro.numero_orden)
                    .eq('estado_general', 'completada');
            }
        }

        // 3. Borrar el historial
        for (const registro of data) {
            const { error } = await supabaseClient
                .from('historial_ordenes')
                .delete()
                .eq('id', registro.id);
            if (error) throw error;
        }
        
        console.log('✅ Historial y órdenes completadas limpiadas');
        return { success: true };
    } catch (error) {
        console.error('❌ Error al limpiar historial:', error);
        return { success: false, error: error.message };
    }
}
// ==========================================
// EXPORTAR FUNCIONES
// ==========================================
async function obtenerSiguienteNumeroOrden() {
    try {
        const { data: activas } = await supabaseClient
            .from('ordenes')
            .select('numero_orden');

        const { data: historialData } = await supabaseClient
            .from('historial_ordenes')
            .select('numero_orden');

        let maxNum = 0;

        (activas || []).forEach(o => {
            const n = parseInt(o.numero_orden) || 0;
            if (n > maxNum) maxNum = n;
        });

        (historialData || []).forEach(o => {
            const n = parseInt(o.numero_orden) || 0;
            if (n > maxNum) maxNum = n;
        });

        return String(maxNum + 1).padStart(3, '0');
    } catch (error) {
        return null;
    }
}

async function verificarLogin(clave) {
    const { data, error } = await supabaseClient
        .from('usuarios')
        .select('id')
        .eq('clave', clave)
        .single();
    return !error && data;
}

// ==========================================
// SUPABASE STORAGE - IMÁGENES
// ==========================================

async function subirImagen(archivo, carpeta) {
    try {
        const extension = archivo.name.split('.').pop() || 'jpg';
        const nombreArchivo = `${carpeta}/${Date.now()}_${Math.random().toString(36).substring(2)}.${extension}`;
        
        const { data, error } = await supabaseClient.storage
            .from('imagenes-ordenes')
            .upload(nombreArchivo, archivo, {
                cacheControl: '3600',
                upsert: false
            });
        
        if (error) throw error;
        
        const { data: urlData } = supabaseClient.storage
            .from('imagenes-ordenes')
            .getPublicUrl(nombreArchivo);
        
        return { success: true, url: urlData.publicUrl };
    } catch (error) {
        console.error('❌ Error al subir imagen:', error);
        return { success: false, error: error.message };
    }
}

async function eliminarImagen(url) {
    try {
        if (!url || !url.includes('imagenes-ordenes')) return;
        const path = url.split('/imagenes-ordenes/')[1];
        if (!path) return;
        await supabaseClient.storage.from('imagenes-ordenes').remove([path]);
    } catch (error) {
        console.error('Error al eliminar imagen:', error);
    }
}
// ---------- Avisos del jefe para las tablets ----------
// Tabla "avisos" (se crea con ACTUALIZACION-NOVIEMBRE.sql). Si todavía no existe, las tablets siguen funcionando sin avisos.
// areas: lista de áreas que lo reciben (vacía = todas). numeroOrden: la orden de la que habla, si es de una.
async function crearAviso(texto, imagen, areas, numeroOrden) {
    try {
        const { error } = await supabaseClient.from('avisos').insert([{ texto: texto || '', imagen: imagen || null, areas: areas && areas.length ? areas : null, numero_orden: numeroOrden || null }]);
        if (error) throw error;
        return { success: true };
    } catch (error) {
        console.error('Error al enviar el aviso:', error);
        return { success: false, error: error.message };
    }
}

// Los avisos de las últimas 24 horas, el más nuevo primero
async function obtenerAvisos() {
    try {
        const { data, error } = await supabaseClient.from('avisos').select('*').order('creado', { ascending: false }).limit(20);
        if (error) throw error;
        const desde = Date.now() - 24 * 60 * 60 * 1000;
        return (data || []).filter((a) => new Date(a.creado).getTime() >= desde);
    } catch (error) {
        return [];
    }
}

// Para usar en otros archivos:
window.DB = {
    // Órdenes
    obtenerOrdenes,
    obtenerOrdenesONull,
    obtenerOrden,
    registrarAvance,
    completarArea,
    crearOrden,
    actualizarOrden,
    eliminarOrden,
    actualizarEstadoArea,
    actualizarProgresoArea,
    
    // Historial
    moverAHistorial,
    obtenerHistorial,
    limpiarHistorial,
    
    // Utilidades
    sincronizarConSupabase,
    verificarConexion,
    guardarRespaldoLocal,
    obtenerSiguienteNumeroOrden,
    verificarLogin,
    subirImagen,
    eliminarImagen,

    // Avisos para las tablets
    crearAviso,
    obtenerAvisos

};



console.log('✅ Database.js cargado correctamente');